import { Column, Entity } from 'typeorm';
import { BaseEntity } from '../../../shared/entities/base.entity';

export enum CostAllocationRunStatus {
  POSTED = 'posted',
  REVERSED = 'reversed',
}

/**
 * One allocation of an accounting period: a single posted journal entry
 * (source type `cost_allocation`) dated the period's last day. At most one
 * POSTED run per period; reversing it allows a new run.
 */
@Entity('cost_allocation_runs')
export class CostAllocationRun extends BaseEntity {
  @Column({ type: 'uuid' })
  accountingPeriodId!: string;

  @Column({ type: 'uuid' })
  fiscalYearId!: string;

  @Column({ type: 'date' })
  entryDate!: string;

  @Column({
    type: 'varchar',
    length: 20,
    default: CostAllocationRunStatus.POSTED,
  })
  status!: CostAllocationRunStatus;

  @Column({ type: 'decimal', precision: 18, scale: 2, default: 0 })
  totalAmount!: string;

  @Column({ type: 'int', default: 0 })
  ruleCount!: number;

  @Column({ type: 'uuid', nullable: true })
  journalEntryId!: string | null;

  @Column({ type: 'uuid', nullable: true })
  reversalJournalEntryId!: string | null;

  @Column({ type: 'text', nullable: true })
  notes!: string | null;

  @Column({ type: 'uuid', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'uuid', nullable: true })
  reversedBy!: string | null;

  @Column({ type: 'datetime', nullable: true })
  reversedAt!: Date | null;

  @Column({ type: 'varchar', length: 500, nullable: true })
  reversalReason!: string | null;
}
