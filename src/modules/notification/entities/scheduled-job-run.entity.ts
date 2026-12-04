import { Column, Entity, PrimaryColumn } from 'typeorm';

/**
 * One row per daily job per (Cairo) day. Inserting it is the "claim": only the
 * server process that inserts it runs the job — safe with restarts and several
 * pm2 instances.
 */
@Entity('scheduled_job_runs')
export class ScheduledJobRun {
  @PrimaryColumn({ type: 'varchar', length: 60 })
  job!: string;

  @PrimaryColumn({ type: 'date' })
  runDate!: string;

  @Column({ type: 'timestamp', default: () => 'CURRENT_TIMESTAMP' })
  startedAt!: Date;

  @Column({ type: 'timestamp', nullable: true })
  finishedAt!: Date | null;

  /** Short result (counts) or the error message. */
  @Column({ type: 'varchar', length: 500, nullable: true })
  result!: string | null;
}
