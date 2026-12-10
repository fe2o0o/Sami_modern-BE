import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../../shared/entities/base.entity';
import { numericTransformer } from '../../../shared/transformers/numeric.transformer';
import { StockAuditStatus } from '../stock-audit.enum';

/** «جرد المخزون» header — one audit covers branch parts, each with one sheet per warehouse. */
@Entity('stock_audits')
export class StockAudit extends BaseEntity {
  @Index({ unique: true })
  @Column({ type: 'varchar', length: 50 })
  auditNumber!: string;

  @Column({ type: 'varchar', length: 200 })
  title!: string;

  @Column({ type: 'date', nullable: true })
  plannedDate!: string | null;

  @Index()
  @Column({ type: 'varchar', length: 20, default: StockAuditStatus.DRAFT })
  status!: StockAuditStatus;

  /** Counters never see system quantities (the portal never shows them anyway). */
  @Column({ type: 'boolean', default: true })
  blind!: boolean;

  /** Optional filter: only products of these categories (and their sub-categories). */
  @Column({ type: 'json', nullable: true })
  categoryIds!: string[] | null;

  @Column({ type: 'text', nullable: true })
  notes!: string | null;

  @Column({ type: 'int', default: 0 })
  sheetsCount!: number;

  @Column({ type: 'int', default: 0 })
  approvedSheets!: number;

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
  completedAt!: Date | null;

  @Column({ type: 'datetime', nullable: true })
  cancelledAt!: Date | null;

  @Column({ type: 'uuid', nullable: true })
  cancelledBy!: string | null;

  @Column({ type: 'text', nullable: true })
  cancelReason!: string | null;

  @Column({ type: 'uuid', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'uuid', nullable: true })
  updatedBy!: string | null;

  @Column({ type: 'uuid', nullable: true })
  deletedBy!: string | null;
}
