import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../../shared/entities/base.entity';
import { numericTransformer } from '../../../shared/transformers/numeric.transformer';

/** One branch's part of an audit: groups that branch's warehouse sheets. */
@Entity('stock_audit_branches')
export class StockAuditBranch extends BaseEntity {
  @Index()
  @Column({ type: 'uuid' })
  stockAuditId!: string;

  /** Null = warehouses not linked to a branch. */
  @Index()
  @Column({ type: 'uuid', nullable: true })
  branchId!: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  branchName!: string | null;

  /** Optional branch supervisor (employee): sees every sheet of the part in the portal. */
  @Column({ type: 'uuid', nullable: true })
  supervisorEmployeeId!: string | null;

  /** pending | in_progress | completed | cancelled (rolled up from the sheets). */
  @Column({ type: 'varchar', length: 20, default: 'pending' })
  status!: string;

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
}
