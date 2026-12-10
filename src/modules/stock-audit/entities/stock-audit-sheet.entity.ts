import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../../shared/entities/base.entity';
import { numericTransformer } from '../../../shared/transformers/numeric.transformer';
import { StockAuditSheetStatus } from '../stock-audit.enum';

/**
 * The working unit of an audit: ONE warehouse. Own assignees, snapshot, lines,
 * approval and — when it has variances — its own posted inventory adjustment.
 */
@Entity('stock_audit_sheets')
export class StockAuditSheet extends BaseEntity {
  @Index()
  @Column({ type: 'uuid' })
  stockAuditId!: string;

  @Index()
  @Column({ type: 'uuid' })
  auditBranchId!: string;

  @Index()
  @Column({ type: 'uuid', nullable: true })
  branchId!: string | null;

  @Column({ type: 'uuid' })
  warehouseId!: string;

  @Column({ type: 'varchar', length: 255, nullable: true })
  warehouseName!: string | null;

  @Index({ unique: true })
  @Column({ type: 'varchar', length: 60 })
  sheetNumber!: string;

  @Column({ type: 'varchar', length: 20, default: StockAuditSheetStatus.PENDING })
  status!: StockAuditSheetStatus;

  /** D1 — block every stock movement of the warehouse while this sheet is being counted. */
  @Column({ type: 'boolean', default: false })
  freezeStock!: boolean;

  @Column({ type: 'datetime', nullable: true })
  snapshotAt!: Date | null;

  /** The day counting started — the adjustment's posting date (D5). */
  @Column({ type: 'date', nullable: true })
  countDate!: string | null;

  @Column({ type: 'datetime', nullable: true })
  startedAt!: Date | null;

  @Column({ type: 'uuid', nullable: true })
  startedBy!: string | null;

  @Column({ type: 'uuid', nullable: true })
  startedByEmployeeId!: string | null;

  @Column({ type: 'datetime', nullable: true })
  submittedAt!: Date | null;

  @Column({ type: 'uuid', nullable: true })
  submittedBy!: string | null;

  @Column({ type: 'uuid', nullable: true })
  submittedByEmployeeId!: string | null;

  @Column({ type: 'datetime', nullable: true })
  returnedAt!: Date | null;

  @Column({ type: 'uuid', nullable: true })
  returnedBy!: string | null;

  @Column({ type: 'text', nullable: true })
  returnNote!: string | null;

  @Column({ type: 'datetime', nullable: true })
  approvedAt!: Date | null;

  @Column({ type: 'uuid', nullable: true })
  approvedBy!: string | null;

  /** The adjustment this sheet posted (null when it had no postable variance). */
  @Column({ type: 'uuid', nullable: true })
  inventoryAdjustmentId!: string | null;

  @Column({ type: 'varchar', length: 50, nullable: true })
  adjustmentNumber!: string | null;

  @Column({ type: 'date', nullable: true })
  postingDate!: string | null;

  /** E.g. «تاريخ العدّ في فترة مغلقة — رُحّلت بتاريخ اليوم». */
  @Column({ type: 'text', nullable: true })
  postingNote!: string | null;

  @Column({ type: 'int', default: 0 })
  linesCount!: number;

  @Column({ type: 'int', default: 0 })
  countedLines!: number;

  @Column({ type: 'int', default: 0 })
  varianceLines!: number;

  /** Lines with a variance that will NOT be posted (made-to-order stock — D7). */
  @Column({ type: 'int', default: 0 })
  flaggedLines!: number;

  @Column({ type: 'decimal', precision: 18, scale: 3, default: 0, transformer: numericTransformer })
  shortageQty!: number;

  @Column({ type: 'decimal', precision: 18, scale: 2, default: 0, transformer: numericTransformer })
  shortageValue!: number;

  @Column({ type: 'decimal', precision: 18, scale: 3, default: 0, transformer: numericTransformer })
  surplusQty!: number;

  @Column({ type: 'decimal', precision: 18, scale: 2, default: 0, transformer: numericTransformer })
  surplusValue!: number;

  @Column({ type: 'decimal', precision: 18, scale: 2, default: 0, transformer: numericTransformer })
  netValue!: number;

  @Column({ type: 'datetime', nullable: true })
  reversedAt!: Date | null;

  @Column({ type: 'uuid', nullable: true })
  reversedBy!: string | null;

  @Column({ type: 'text', nullable: true })
  reversalReason!: string | null;

  @Column({ type: 'datetime', nullable: true })
  cancelledAt!: Date | null;

  @Column({ type: 'uuid', nullable: true })
  cancelledBy!: string | null;

  @Column({ type: 'text', nullable: true })
  notes!: string | null;

  @Column({ type: 'uuid', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'uuid', nullable: true })
  updatedBy!: string | null;
}
