import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../../shared/entities/base.entity';
import { numericTransformer } from '../../../shared/transformers/numeric.transformer';

/** Where one stage of an order stands. */
export enum OrderStageStatus {
  PENDING = 'pending',
  IN_PROGRESS = 'in_progress',
  DONE = 'done',
}

export const ORDER_STAGE_STATUS_LABELS: Record<OrderStageStatus, string> = {
  [OrderStageStatus.PENDING]: 'لم تبدأ',
  [OrderStageStatus.IN_PROGRESS]: 'جارية',
  [OrderStageStatus.DONE]: 'تمت',
};

/**
 * One production stage of an INTERNAL manufacturing order, copied from the
 * product's route and moved forward by the operations supervisor. This is the
 * PRODUCT's progress (تقطيع → … → تشطيب) — separate from the order's own status.
 */
@Entity('manufacturing_order_stages')
export class ManufacturingOrderStage extends BaseEntity {
  @Index()
  @Column({ type: 'uuid' })
  manufacturingOrderId!: string;

  /** The master stage (kept for filtering); the name is a snapshot. */
  @Column({ type: 'uuid', nullable: true })
  stageId!: string | null;

  @Column({ type: 'varchar', length: 100 })
  stageName!: string;

  @Column({ type: 'int', default: 1 })
  sequence!: number;

  @Column({ type: 'int', nullable: true })
  expectedDays!: number | null;

  @Column({ type: 'varchar', length: 20, default: OrderStageStatus.PENDING })
  status!: OrderStageStatus;

  @Column({ type: 'datetime', nullable: true })
  startedAt!: Date | null;

  @Column({ type: 'uuid', nullable: true })
  startedBy!: string | null;

  /** Who started it when not an ERP user (e.g. «<employee> (بوابة الموظف)»). */
  @Column({ type: 'varchar', length: 150, nullable: true })
  startedByLabel!: string | null;

  @Column({ type: 'datetime', nullable: true })
  completedAt!: Date | null;

  @Column({ type: 'uuid', nullable: true })
  completedBy!: string | null;

  @Column({ type: 'varchar', length: 150, nullable: true })
  completedByLabel!: string | null;

  @Column({ type: 'text', nullable: true })
  notes!: string | null;

  // ── Worker wage (أجور العمال) — internal orders ──
  /** The HR employee who does this stage (gets the wage). */
  @Column({ type: 'uuid', nullable: true })
  employeeId!: string | null;

  @Column({ type: 'varchar', length: 150, nullable: true })
  employeeName!: string | null;

  /** Wage per produced unit (copied from the product's route, editable on the order). */
  @Column({ type: 'decimal', precision: 18, scale: 2, nullable: true, transformer: numericTransformer })
  unitWage!: number | null;

  /** Booked wage = unit wage × order quantity, set when the stage is completed. */
  @Column({ type: 'decimal', precision: 18, scale: 2, default: 0, transformer: numericTransformer })
  wageAmount!: number;

  /** Entry DR product cost / CR «أجور تصنيع مستحقة» (employee) — null when not booked. */
  @Column({ type: 'uuid', nullable: true })
  wageJournalEntryId!: string | null;
}
