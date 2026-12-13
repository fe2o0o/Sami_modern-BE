import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../../shared/entities/base.entity';
import { numericTransformer } from '../../../shared/transformers/numeric.transformer';
import { StockAuditLineStatus } from '../stock-audit.enum';

/**
 * One product on a sheet. `expected_qty` is the live shelf quantity (regular +
 * made-to-order) at the moment the line was last counted, so stock that kept
 * moving during the count never shows up as a variance.
 */
@Entity('stock_audit_lines')
@Index(['sheetId', 'productId'], { unique: true })
export class StockAuditLine extends BaseEntity {
  @Column({ type: 'uuid' })
  sheetId!: string;

  @Column({ type: 'int', default: 1 })
  lineNumber!: number;

  @Index()
  @Column({ type: 'uuid' })
  productId!: string;

  @Column({ type: 'varchar', length: 100, nullable: true })
  productCode!: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  barcode!: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  productName!: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  unitName!: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  categoryName!: string | null;

  /** Found on the shelf but not in the snapshot (added while counting). */
  @Column({ type: 'boolean', default: false })
  isExtra!: boolean;

  @Column({ type: 'decimal', precision: 18, scale: 3, default: 0, transformer: numericTransformer })
  snapshotQty!: number;

  @Column({ type: 'decimal', precision: 18, scale: 3, default: 0, transformer: numericTransformer })
  snapshotMtoQty!: number;

  @Column({ type: 'decimal', precision: 18, scale: 3, default: 0, transformer: numericTransformer })
  snapshotReservedQty!: number;

  /** Average cost (else the product cost price) — values the variance; surplus is received at it. */
  @Column({ type: 'decimal', precision: 18, scale: 2, default: 0, transformer: numericTransformer })
  unitCost!: number;

  @Column({ type: 'decimal', precision: 18, scale: 3, nullable: true, transformer: numericTransformer })
  expectedQty!: number | null;

  @Column({ type: 'decimal', precision: 18, scale: 3, nullable: true, transformer: numericTransformer })
  countedQty!: number | null;

  @Column({ type: 'decimal', precision: 18, scale: 3, default: 0, transformer: numericTransformer })
  varianceQty!: number;

  @Column({ type: 'decimal', precision: 18, scale: 2, default: 0, transformer: numericTransformer })
  varianceValue!: number;

  /** D7 — the product has made-to-order stock here: a variance is flagged, not posted. */
  @Column({ type: 'boolean', default: false })
  mtoFlag!: boolean;

  @Column({ type: 'varchar', length: 20, default: StockAuditLineStatus.PENDING })
  lineStatus!: StockAuditLineStatus;

  /**
   * Sent back for recount and still open for counting (QA A2). While any line of
   * the sheet has it, ONLY these lines can be counted; cleared on submit. Unlike
   * `lineStatus` it stays set after the line is recounted, so it can be corrected.
   */
  @Column({ type: 'boolean', default: false })
  recountOpen!: boolean;

  @Column({ type: 'varchar', length: 30, nullable: true })
  reasonCode!: string | null;

  @Column({ type: 'text', nullable: true })
  note!: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  location!: string | null;

  @Column({ type: 'datetime', nullable: true })
  lastCountedAt!: Date | null;

  @Column({ type: 'uuid', nullable: true })
  lastCountedBy!: string | null;

  @Column({ type: 'uuid', nullable: true })
  lastCountedByEmployeeId!: string | null;
}
