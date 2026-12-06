import { Column, Entity, Index, OneToMany } from 'typeorm';
import { BaseEntity } from '../../../shared/entities/base.entity';
import { ContractStatus } from '../sales-contract.enum';
import { SalesContractItem } from './sales-contract-item.entity';

/**
 * A custom-order contract created from a POSTED sales invoice (optional).
 * Header data is snapshotted from the invoice; the invoice itself is never touched.
 * Several contracts may cover one invoice, never more than its quantities.
 */
@Entity('sales_contracts')
export class SalesContract extends BaseEntity {
  /** CT-YYYY-000001 — given at creation (drafts are printed for review). */
  @Index({ unique: true })
  @Column({ type: 'varchar', length: 50 })
  contractNumber!: string;

  @Index()
  @Column({ type: 'uuid' })
  salesInvoiceId!: string;

  @Column({ type: 'varchar', length: 50, nullable: true })
  invoiceNumber!: string | null;

  @Column({ type: 'date' })
  invoiceDate!: string;

  @Index()
  @Column({ type: 'uuid' })
  customerId!: string;

  @Column({ type: 'varchar', length: 255, nullable: true })
  customerName!: string | null;

  @Index()
  @Column({ type: 'uuid', nullable: true })
  branchId!: string | null;

  @Column({ type: 'uuid', nullable: true })
  fiscalYearId!: string | null;

  @Column({ type: 'date' })
  contractDate!: string;

  @Column({ type: 'date', nullable: true })
  expectedDeliveryDate!: string | null;

  @Index()
  @Column({ type: 'varchar', length: 30, default: ContractStatus.DRAFT })
  status!: ContractStatus;

  /** Contract version: +1 for every approved change request (BaseEntity.version is the row lock). */
  @Column({ type: 'int', default: 1 })
  revision!: number;

  /** Printed on the contract. */
  @Column({ type: 'text', nullable: true })
  notes!: string | null;

  /** Never printed. */
  @Column({ type: 'text', nullable: true })
  internalNotes!: string | null;

  // ── workflow (filled by later phases) ──
  @Column({ type: 'date', nullable: true })
  signatureDate!: string | null;

  @Column({ type: 'datetime', nullable: true })
  reviewedAt!: Date | null;

  @Column({ type: 'uuid', nullable: true })
  reviewedBy!: string | null;

  @Column({ type: 'datetime', nullable: true })
  confirmedAt!: Date | null;

  @Column({ type: 'uuid', nullable: true })
  confirmedBy!: string | null;

  @Column({ type: 'datetime', nullable: true })
  cancelledAt!: Date | null;

  @Column({ type: 'uuid', nullable: true })
  cancelledBy!: string | null;

  @Column({ type: 'text', nullable: true })
  cancelReason!: string | null;

  @OneToMany(() => SalesContractItem, (i) => i.contract, { cascade: true })
  items!: SalesContractItem[];

  @Column({ type: 'uuid', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'uuid', nullable: true })
  updatedBy!: string | null;

  @Column({ type: 'uuid', nullable: true })
  deletedBy!: string | null;
}
