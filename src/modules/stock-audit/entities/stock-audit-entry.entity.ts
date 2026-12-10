import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../../shared/entities/base.entity';
import { numericTransformer } from '../../../shared/transformers/numeric.transformer';
import { StockAuditEntryMode, StockAuditEntrySource } from '../stock-audit.enum';

/** Append-only trail: every count entered on a sheet line, by whom and from where. */
@Entity('stock_audit_entries')
export class StockAuditEntry extends BaseEntity {
  @Index()
  @Column({ type: 'uuid' })
  sheetId!: string;

  @Index()
  @Column({ type: 'uuid' })
  lineId!: string;

  @Column({ type: 'uuid' })
  productId!: string;

  @Column({ type: 'decimal', precision: 18, scale: 3, default: 0, transformer: numericTransformer })
  qty!: number;

  @Column({ type: 'varchar', length: 10, default: StockAuditEntryMode.SET })
  mode!: StockAuditEntryMode;

  @Column({ type: 'decimal', precision: 18, scale: 3, default: 0, transformer: numericTransformer })
  resultingQty!: number;

  @Column({ type: 'varchar', length: 10, default: StockAuditEntrySource.ERP })
  source!: StockAuditEntrySource;

  @Column({ type: 'uuid', nullable: true })
  userId!: string | null;

  @Column({ type: 'uuid', nullable: true })
  employeeId!: string | null;
}
