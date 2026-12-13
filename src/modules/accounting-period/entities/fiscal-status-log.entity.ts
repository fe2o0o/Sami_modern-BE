import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../../shared/entities/base.entity';

export type FiscalStatusTarget = 'fiscal_year' | 'accounting_period';
export type FiscalStatusAction = 'closed' | 'reopened';

/**
 * History of closing / reopening fiscal years and accounting periods (QA M3).
 * A reopen keeps the reason and who had closed it (and when) — the year/period
 * itself only carries its current state.
 */
@Entity('fiscal_status_logs')
export class FiscalStatusLog extends BaseEntity {
  @Column({ type: 'varchar', length: 20 })
  targetType!: FiscalStatusTarget;

  @Index()
  @Column({ type: 'varchar', length: 36 })
  targetId!: string;

  /** The year itself, or the period's year — the history is listed per year. */
  @Index()
  @Column({ type: 'varchar', length: 36 })
  fiscalYearId!: string;

  @Column({ type: 'varchar', length: 20 })
  action!: FiscalStatusAction;

  @Column({ type: 'varchar', length: 500, nullable: true })
  reason!: string | null;

  @Column({ type: 'varchar', length: 36, nullable: true })
  actorId!: string | null;

  /** On reopen: who had closed it and when (cleared from the year/period itself). */
  @Column({ type: 'varchar', length: 36, nullable: true })
  previousClosedBy!: string | null;

  @Column({ type: 'timestamp', nullable: true })
  previousClosedAt!: Date | null;
}
