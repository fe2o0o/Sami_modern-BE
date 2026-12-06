import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { NotificationService } from '../notification.service';
import { NotificationSeverity, NotificationType } from '../notification.enum';
import { EMPLOYMENT_STATUS_LABELS, EmploymentStatus } from '../../hr/enums/hr.enum';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- raw SQL rows
type Row = Record<string, any>;

function money(v: unknown): string {
  return (Number(v) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/**
 * HR money and attendance: payroll runs (approve / pay / reverse, and «تم صرف
 * راتبك» to each employee in the portal), custody (post / settle), rejected
 * check-ins, punch reviews (to the employee) and employment status changes.
 * Fire-and-forget; recipients = the admin's rule.
 */
@Injectable()
export class PayrollNotifications {
  private readonly logger = new Logger(PayrollNotifications.name);

  constructor(
    private readonly notifications: NotificationService,
    private readonly dataSource: DataSource,
  ) {}

  private run(label: string, fn: () => Promise<void>): void {
    void fn().catch((err: Error) => this.logger.error(`${label}: ${err.message}`));
  }

  private async one(sql: string, params: unknown[]): Promise<Row | undefined> {
    return ((await this.dataSource.query(sql, params)) as Row[])[0];
  }

  private async userName(id: string | null | undefined): Promise<string> {
    if (!id) return '';
    return String((await this.one('SELECT full_name AS name FROM users WHERE id = ?', [id]))?.name ?? '');
  }

  private async employeeBranches(employeeId: string): Promise<string[]> {
    const rows: { b: string }[] = await this.dataSource.query('SELECT branch_id AS b FROM employee_branches WHERE employee_id = ?', [employeeId]);
    return rows.map((r) => r.b);
  }

  // ── payroll ─────────────────────────────────────────

  private payrollRun(id: string) {
    return this.one(
      `SELECT run_number AS number, branch_id AS branchId, branch_name AS branch, DATE_FORMAT(period_month, '%Y-%m') AS month,
              total_net AS net, paid_amount AS paid, employees_count AS employees, reversal_reason AS reason, status
         FROM payroll_runs WHERE id = ?`,
      [id],
    );
  }

  payroll(id: string, action: 'approved' | 'reversed', actorId: string | null | undefined): void {
    this.run(`payroll.${action}`, async () => {
      const r = await this.payrollRun(id);
      if (!r) return;
      const approved = action === 'approved';
      await this.notifications.emit(approved ? NotificationType.PAYROLL_APPROVED : NotificationType.PAYROLL_REVERSED, {
        branchIds: [r.branchId],
        excludeUserIds: [actorId],
        staff: {
          severity: approved ? NotificationSeverity.SUCCESS : NotificationSeverity.DANGER,
          title: approved ? 'اعتماد مسير رواتب {month} — {branch}' : 'عكس مسير رواتب {month} — {branch}',
          body: approved
            ? 'مسير {number} · {employees} موظف · الصافي {net} · جاهز للصرف · بواسطة {actor}'
            : 'مسير {number} · الصافي {net} · السبب: {reason} · بواسطة {actor}',
          params: { number: r.number, month: r.month, branch: r.branch ?? '', employees: Number(r.employees) || 0, net: money(r.net), reason: r.reason || '—', actor: await this.userName(actorId) },
          link: `/app/hr/payroll/${id}`,
          entityType: 'payroll_run',
          entityId: id,
          branchId: r.branchId ?? null,
          actorUserId: actorId ?? null,
        },
      });
    });
  }

  /** The payment just made on the run → staff, and each paid employee (portal). */
  payrollPaid(id: string, actorId: string | null | undefined): void {
    this.run('payroll.paid', async () => {
      const r = await this.payrollRun(id);
      const p = await this.one(
        `SELECT id, amount, method, \`lines\` AS paidLines FROM payroll_payments
          WHERE run_id = ? AND status = 'posted' AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1`,
        [id],
      );
      if (!r || !p) return;
      const lines: { employeeId: string; amount: number }[] = typeof p.paidLines === 'string' ? JSON.parse(p.paidLines) : (p.paidLines ?? []);
      await this.notifications.emit(NotificationType.PAYROLL_PAID, {
        branchIds: [r.branchId],
        excludeUserIds: [actorId],
        staff: {
          severity: NotificationSeverity.SUCCESS,
          title: 'صرف رواتب {month} — {branch}',
          body: 'مسير {number} · صُرف {amount} لـ {count} موظف · المصروف {paid} من {net} · بواسطة {actor}',
          params: {
            number: r.number,
            month: r.month,
            branch: r.branch ?? '',
            amount: money(p.amount),
            count: lines.length,
            paid: money(r.paid),
            net: money(r.net),
            actor: await this.userName(actorId),
          },
          link: `/app/hr/payroll/${id}`,
          entityType: 'payroll_run',
          entityId: id,
          branchId: r.branchId ?? null,
          actorUserId: actorId ?? null,
        },
      });
      for (const l of lines) {
        if (!(Number(l.amount) > 0) || !l.employeeId) continue;
        await this.notifications.emit(NotificationType.SALARY_PAID, {
          employeeId: l.employeeId,
          employee: {
            severity: NotificationSeverity.SUCCESS,
            title: 'تم صرف راتبك عن {month}',
            body: 'المبلغ المصروف: {amount}',
            params: { month: r.month, amount: money(l.amount) },
            entityType: 'payroll_run',
            entityId: id,
            branchId: r.branchId ?? null,
          },
        });
      }
    });
  }

  // ── custody ─────────────────────────────────────────

  custody(id: string, action: 'posted' | 'settled', actorId: string | null | undefined): void {
    this.run(`custody.${action}`, async () => {
      const c = await this.one(
        `SELECT custody_number AS number, employee_name AS employee, branch_id AS branchId, amount, settled_amount AS settled, purpose, status
           FROM employee_custodies WHERE id = ?`,
        [id],
      );
      if (!c) return;
      const posted = action === 'posted';
      let last = 0;
      if (!posted) {
        const s = await this.one(
          'SELECT amount FROM employee_custody_settlements WHERE custody_id = ? AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1',
          [id],
        );
        last = Number(s?.amount ?? 0);
      }
      const remaining = Math.max(0, (Number(c.amount) || 0) - (Number(c.settled) || 0));
      await this.notifications.emit(posted ? NotificationType.CUSTODY_POSTED : NotificationType.CUSTODY_SETTLED, {
        branchIds: [c.branchId],
        excludeUserIds: [actorId],
        staff: {
          severity: posted ? NotificationSeverity.INFO : NotificationSeverity.SUCCESS,
          title: posted ? 'صرف عهدة {number} — {employee}' : remaining > 0.009 ? 'تسوية جزئية لعهدة {number} — {employee}' : 'تسوية عهدة {number} بالكامل — {employee}',
          body: posted ? '{amount} · الغرض: {purpose} · بواسطة {actor}' : 'سُوّي {last} · المتبقي {remaining} من {amount} · بواسطة {actor}',
          params: {
            number: c.number,
            employee: c.employee ?? '',
            amount: money(c.amount),
            purpose: c.purpose || '—',
            last: money(last),
            remaining: money(remaining),
            actor: await this.userName(actorId),
          },
          link: `/app/hr/custodies/${id}`,
          entityType: 'custody',
          entityId: id,
          branchId: c.branchId ?? null,
          actorUserId: actorId ?? null,
        },
      });
    });
  }

  // ── attendance ──────────────────────────────────────

  /** A check-in / out from the portal was refused (outside the branch, weak GPS…). */
  punchRejected(employeeId: string, punchType: string, reason: string, branchId: string | null): void {
    this.run('punchRejected', async () => {
      const e = await this.one('SELECT name FROM employees WHERE id = ?', [employeeId]);
      const branches = branchId ? [branchId] : await this.employeeBranches(employeeId);
      await this.notifications.emit(NotificationType.ATTENDANCE_PUNCH_REJECTED, {
        branchIds: branches,
        staff: {
          severity: NotificationSeverity.WARNING,
          title: punchType === 'out' ? 'رفض بصمة انصراف — {name}' : 'رفض بصمة حضور — {name}',
          body: '{reason}',
          params: { name: e?.name ?? '', reason },
          link: '/app/hr/attendance/punches',
          entityType: 'attendance_punch',
          entityId: employeeId,
          branchId: branchId ?? null,
        },
      });
    });
  }

  /** An accepted punch with fake-location signs → HR reviews it in the punches log. */
  punchSuspicious(punchId: string, employeeId: string, punchType: string, flags: string[], branchId: string | null): void {
    this.run('punchSuspicious', async () => {
      const e = await this.one('SELECT name FROM employees WHERE id = ?', [employeeId]);
      const branches = branchId ? [branchId] : await this.employeeBranches(employeeId);
      await this.notifications.emit(NotificationType.ATTENDANCE_PUNCH_SUSPICIOUS, {
        branchIds: branches,
        staff: {
          severity: NotificationSeverity.WARNING,
          title: punchType === 'out' ? 'بصمة انصراف مشبوهة — {name}' : 'بصمة حضور مشبوهة — {name}',
          body: '{reason}',
          params: { name: e?.name ?? '', reason: flags.join(' · ') },
          link: '/app/hr/attendance/punches?suspicious=1',
          entityType: 'attendance_punch',
          entityId: punchId,
          branchId: branchId ?? null,
        },
      });
    });
  }

  /** HR approved a rejected punch or voided one → the employee (portal). */
  punchReviewed(punchId: string, action: 'approved' | 'voided', actorId: string | null | undefined): void {
    this.run('punchReviewed', async () => {
      const p = await this.one(
        `SELECT employee_id AS employeeId, punch_type AS type, DATE_FORMAT(work_date, '%Y-%m-%d') AS date, local_time AS time,
                branch_id AS branchId, void_reason AS reason
           FROM attendance_punches WHERE id = ?`,
        [punchId],
      );
      if (!p) return;
      const approved = action === 'approved';
      await this.notifications.emit(NotificationType.ATTENDANCE_PUNCH_REVIEWED, {
        employeeId: p.employeeId,
        excludeUserIds: [actorId],
        employee: {
          severity: approved ? NotificationSeverity.SUCCESS : NotificationSeverity.WARNING,
          title: approved ? 'تم اعتماد {typeLabel} يوم {date}' : 'تم إلغاء {typeLabel} يوم {date}',
          body: approved ? 'الساعة {time} — تُحتسب الآن في حضورك' : 'الساعة {time} · السبب: {reason}',
          params: { typeLabel: p.type === 'out' ? 'بصمة الانصراف' : 'بصمة الحضور', date: p.date, time: p.time ?? '', reason: p.reason || '—' },
          link: '/history',
          entityType: 'attendance_punch',
          entityId: punchId,
          branchId: p.branchId ?? null,
        },
      });
    });
  }

  // ── employee status ─────────────────────────────────

  employeeStatus(employeeId: string, actorId: string | null | undefined): void {
    this.run('employeeStatus', async () => {
      const e = await this.one(
        `SELECT name, employment_status AS status, DATE_FORMAT(exit_date, '%Y-%m-%d') AS exitDate, exit_reason AS reason
           FROM employees WHERE id = ?`,
        [employeeId],
      );
      if (!e) return;
      const last = await this.one('SELECT from_status AS fromStatus FROM employee_status_changes WHERE employee_id = ? ORDER BY created_at DESC LIMIT 1', [employeeId]);
      const from = (last?.fromStatus as EmploymentStatus | undefined) ?? null;
      const exiting = e.status === EmploymentStatus.RESIGNED || e.status === EmploymentStatus.TERMINATED;
      await this.notifications.emit(NotificationType.EMPLOYEE_STATUS_CHANGED, {
        branchIds: await this.employeeBranches(employeeId),
        excludeUserIds: [actorId],
        staff: {
          severity: exiting ? NotificationSeverity.WARNING : NotificationSeverity.INFO,
          title: 'تغيير حالة الموظف {name}',
          body: exiting ? '{fromLabel} ← {toLabel} · من {date} · السبب: {reason} · بواسطة {actor}' : '{fromLabel} ← {toLabel} · بواسطة {actor}',
          params: {
            name: e.name,
            fromLabel: from ? EMPLOYMENT_STATUS_LABELS[from] : '—',
            toLabel: EMPLOYMENT_STATUS_LABELS[e.status as EmploymentStatus] ?? e.status,
            date: e.exitDate ?? '',
            reason: e.reason || '—',
            actor: await this.userName(actorId),
          },
          link: `/app/hr/employees/${employeeId}`,
          entityType: 'employee',
          entityId: employeeId,
          actorUserId: actorId ?? null,
        },
      });
    });
  }
}
