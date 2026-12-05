import { Column, Entity, Index, OneToMany } from 'typeorm';
import { BaseEntity } from '../../../shared/entities/base.entity';
import { numericTransformer } from '../../../shared/transformers/numeric.transformer';
import {
  SalesDeliveryStatus,
  SalesInvoiceStatus,
  SalesPaymentType,
} from '../enums/sales-invoice.enum';
import { SalesInvoiceItem } from './sales-invoice-item.entity';
import { SalesInvoiceCommission } from './sales-invoice-commission.entity';

/** One part of a split cash collection (treasury / bank GL account + amount). */
export interface SalesCashSplit {
  cashAccountId: string;
  /** The exact treasury / bank (several can share one GL account). */
  treasuryId?: string | null;
  bankAccountId?: string | null;
  amount: number;
  /** Treasury / bank name at the time of sale (for details + print). */
  accountName?: string | null;
}

/**
 * A sales invoice — a business document that, once POSTED, issues inventory,
 * moves the customer subledger and produces exactly one journal entry (all in a
 * single transaction). A DRAFT has no financial or stock effect. POSTED and
 * REVERSED invoices are immutable and never physically deleted; corrections are
 * made via a Sales Return or a document Reversal.
 */
// Dashboards filter posted invoices by date and branch.
@Index('IDX_sales_invoices_status_date_branch', ['status', 'invoiceDate', 'branchId'])
@Entity('sales_invoices')
export class SalesInvoice extends BaseEntity {
  /** Assigned on posting (e.g. SI-2026-000001); drafts have none. */
  @Index({ unique: true })
  @Column({ type: 'varchar', length: 50, nullable: true })
  invoiceNumber!: string | null;

  @Index()
  @Column({ type: 'date' })
  invoiceDate!: string;

  @Index()
  @Column({ type: 'uuid' })
  customerId!: string;

  @Column({ type: 'uuid', nullable: true })
  branchId!: string | null;

  /** Representative warehouse = first stock line's (null if all-manufacturing). */
  @Column({ type: 'uuid', nullable: true })
  warehouseId!: string | null;

  @Column({ type: 'uuid' })
  fiscalYearId!: string;

  @Column({ type: 'uuid' })
  accountingPeriodId!: string;

  @Column({ type: 'enum', enum: SalesPaymentType, default: SalesPaymentType.CREDIT })
  paymentType!: SalesPaymentType;

  /** Cash/bank account for a CASH sale (null for CREDIT). */
  @Column({ type: 'uuid', nullable: true })
  cashAccountId!: string | null;

  // ── Totals (server-authoritative) ──
  @Column({ type: 'decimal', precision: 18, scale: 2, default: 0, transformer: numericTransformer })
  subtotal!: number;

  @Column({ type: 'decimal', precision: 18, scale: 2, default: 0, transformer: numericTransformer })
  discountAmount!: number;

  @Column({ type: 'decimal', precision: 18, scale: 2, default: 0, transformer: numericTransformer })
  taxableAmount!: number;

  @Column({ type: 'decimal', precision: 18, scale: 2, default: 0, transformer: numericTransformer })
  vatAmount!: number;

  @Column({ type: 'decimal', precision: 18, scale: 2, default: 0, transformer: numericTransformer })
  totalAmount!: number;

  @Column({ type: 'decimal', precision: 18, scale: 2, default: 0, transformer: numericTransformer })
  paidAmount!: number;

  @Column({ type: 'decimal', precision: 18, scale: 2, default: 0, transformer: numericTransformer })
  remainingAmount!: number;

  @Index()
  @Column({ type: 'enum', enum: SalesInvoiceStatus, default: SalesInvoiceStatus.DRAFT })
  status!: SalesInvoiceStatus;

  /** Delivery progress once posted (goods are reserved, then shipped via delivery notes). */
  @Column({ type: 'enum', enum: SalesDeliveryStatus, default: SalesDeliveryStatus.PENDING })
  deliveryStatus!: SalesDeliveryStatus;

  @Column({ type: 'text', nullable: true })
  notes!: string | null;

  /** The journal entry produced on posting. */
  @Column({ type: 'uuid', nullable: true })
  journalEntryId!: string | null;

  @Column({ type: 'datetime', nullable: true })
  postedAt!: Date | null;

  @Column({ type: 'uuid', nullable: true })
  postedBy!: string | null;

  // ── Reversal ──
  @Column({ type: 'datetime', nullable: true })
  reversedAt!: Date | null;

  @Column({ type: 'uuid', nullable: true })
  reversedBy!: string | null;

  @Column({ type: 'text', nullable: true })
  reversalReason!: string | null;

  @Column({ type: 'uuid', nullable: true })
  reversalJournalEntryId!: string | null;

  /** Quick sale (بيع سريع): cash, from stock, goods issued + cost booked at posting
   *  (no reservation / delivery order). Booked against the «عميل بيع سريع» customer. */
  @Column({ type: 'boolean', default: false })
  isQuickSale!: boolean;

  /** Quick sale: the walk-in customer's name / mobile as printed on the invoice. */
  @Column({ type: 'varchar', length: 255, nullable: true })
  walkInCustomerName!: string | null;

  @Column({ type: 'varchar', length: 30, nullable: true })
  walkInCustomerMobile!: string | null;

  /** Quick sale paid through more than one treasury / bank (e.g. part cash, rest bank).
   *  Σ amount = totalAmount; `cashAccountId` keeps the first one. Null = one account. */
  @Column({ type: 'json', nullable: true })
  cashSplits!: SalesCashSplit[] | null;

  /** Total sales commission on the invoice (Σ commission lines). */
  @Column({ type: 'decimal', precision: 18, scale: 2, default: 0, transformer: numericTransformer })
  commissionTotal!: number;

  @OneToMany(() => SalesInvoiceItem, (item) => item.salesInvoice, {
    cascade: true,
  })
  items!: SalesInvoiceItem[];

  @OneToMany(() => SalesInvoiceCommission, (c) => c.salesInvoice, {
    cascade: true,
  })
  commissions!: SalesInvoiceCommission[];

  // ── Audit ──
  @Column({ type: 'uuid', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'uuid', nullable: true })
  updatedBy!: string | null;

  @Column({ type: 'uuid', nullable: true })
  deletedBy!: string | null;
}
