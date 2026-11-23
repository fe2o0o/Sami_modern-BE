import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../../shared/entities/base.entity';
import { numericTransformer } from '../../../shared/transformers/numeric.transformer';

/**
 * One worker on a stage of an internal manufacturing order. A stage may have
 * several workers, each with his own rate per unit; the stage's rate (and its
 * cost) is the sum of theirs. On «إنهاء» each worker is owed rate × quantity
 * (one credit line per worker on the stage's wage entry).
 */
@Entity('manufacturing_order_stage_workers')
export class ManufacturingOrderStageWorker extends BaseEntity {
  @Index()
  @Column({ type: 'uuid' })
  orderStageId!: string;

  @Index()
  @Column({ type: 'uuid' })
  manufacturingOrderId!: string;

  @Index()
  @Column({ type: 'uuid' })
  employeeId!: string;

  @Column({ type: 'varchar', length: 150, nullable: true })
  employeeName!: string | null;

  /** This worker's share of the stage rate, per produced unit. */
  @Column({ type: 'decimal', precision: 18, scale: 2, default: 0, transformer: numericTransformer })
  unitWage!: number;

  /** Booked = unit wage × order quantity (0 until the stage is finished). */
  @Column({ type: 'decimal', precision: 18, scale: 2, default: 0, transformer: numericTransformer })
  wageAmount!: number;
}
