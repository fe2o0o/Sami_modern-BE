import { Injectable, Logger, NotFoundException, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { cairoParts } from '../attendance/attendance-time.util';
import { DailyJobResult, DailyNotifications } from './producers/daily.notifications';

const TICK_MS = 5 * 60_000;

/**
 * Server-side daily jobs (no extra package): a 5-minute tick; once the Cairo
 * clock passes `NOTIFY_DAILY_HOUR` (default 8), each job is CLAIMED for the day
 * by inserting `scheduled_job_runs(job, run_date)` — only the process that wins
 * the insert runs it, so restarts and several pm2 instances never double-send.
 * `NOTIFY_SCHEDULER=off` disables it (e.g. on a second server).
 */
@Injectable()
export class NotificationScheduler implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(NotificationScheduler.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly daily: DailyNotifications,
    private readonly dataSource: DataSource,
    private readonly config: ConfigService,
  ) {}

  onApplicationBootstrap(): void {
    if ((this.config.get<string>('NOTIFY_SCHEDULER') ?? 'on').toLowerCase() === 'off') return;
    // first check shortly after boot, then every 5 minutes
    setTimeout(() => void this.tick(), 30_000).unref();
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private get hour(): number {
    const h = Number(this.config.get<string>('NOTIFY_DAILY_HOUR') ?? 8);
    return Number.isFinite(h) && h >= 0 && h < 24 ? h : 8;
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const now = cairoParts();
      if (now.minutes < this.hour * 60) return;
      for (const job of Object.keys(this.daily.jobs)) {
        if (!(await this.claim(job, now.date))) continue;
        await this.execute(job, now.date);
      }
    } catch (err) {
      this.logger.error(`tick failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  private async claim(job: string, date: string): Promise<boolean> {
    const res = (await this.dataSource.query('INSERT IGNORE INTO scheduled_job_runs (job, run_date) VALUES (?, ?)', [job, date])) as { affectedRows?: number };
    return (res?.affectedRows ?? 0) > 0;
  }

  private async execute(job: string, date: string): Promise<DailyJobResult> {
    try {
      const r = await this.daily.jobs[job](date);
      await this.dataSource.query('UPDATE scheduled_job_runs SET finished_at = CURRENT_TIMESTAMP, result = ? WHERE job = ? AND run_date = ?', [
        `sent ${r.sent} · ${r.detail}`.slice(0, 500),
        job,
        date,
      ]);
      this.logger.log(`${job} ${date}: sent ${r.sent} (${r.detail})`);
      return r;
    } catch (err) {
      const msg = (err as Error).message;
      await this.dataSource
        .query('UPDATE scheduled_job_runs SET finished_at = CURRENT_TIMESTAMP, result = ? WHERE job = ? AND run_date = ?', [`error: ${msg}`.slice(0, 500), job, date])
        .catch(() => undefined);
      this.logger.error(`${job} ${date} failed: ${msg}`);
      return { job, sent: 0, detail: `error: ${msg}` };
    }
  }

  /** «تشغيل الآن» from the settings page — today's run (the dedupe keys stop repeats). */
  async runNow(job: string): Promise<DailyJobResult> {
    if (!this.daily.jobs[job]) throw new NotFoundException('مهمة غير معروفة');
    const date = cairoParts().date;
    await this.claim(job, date);
    return this.execute(job, date);
  }

  /** Last runs of every job (newest first). */
  async lastRuns() {
    const rows: { job: string; runDate: string; startedAt: Date; finishedAt: Date | null; result: string | null }[] = await this.dataSource.query(
      `SELECT job, DATE_FORMAT(run_date, '%Y-%m-%d') AS runDate, started_at AS startedAt, finished_at AS finishedAt, result
         FROM scheduled_job_runs ORDER BY run_date DESC, job ASC LIMIT 50`,
    );
    return { hour: this.hour, timezone: 'Africa/Cairo', jobs: Object.keys(this.daily.jobs), runs: rows };
  }
}
