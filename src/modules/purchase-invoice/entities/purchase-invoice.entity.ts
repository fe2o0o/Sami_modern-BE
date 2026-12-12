import { Column, Entity, Index, OneToMany } from 'typeorm';
import { BaseEntity } from '../../../shared/entities/base.entity';
import { numericTransformer } from '../../../shared/transformers/numeric.transformer';
import {
  PurchaseInvoiceStatus,
  PurchasePaymentType,
} from '../enums/purchase-invoice.enum';
import { PurchaseInvoiceItem } from './purchase-invoice-item.entity';
import type { PurchaseLandedExpense } from '../landed-cost.util';

/**
 * A purchase invoice — a business document that, once POSTED, receives inventory,
 * moves the supplier subledger and produces exactly one journal entry (all in a
 * single transaction). A DRAFT has no financial or stock effect. POSTED and
 * REVERSED invoices are immutable and never physically deleted; corrections are
 * made via a Purchase Return or a document Reversal.
 */
@Index('IDX_purchase_invoices_status_date_branch', ['status', 'invoiceDate', 'branchId'])
@Entity('purchase_invoices')
export class PurchaseInvoice extends BaseEntity {
  /** Assigned on posting (e.g. PI-2026-000001); drafts have none. */
  @Index({ unique: true })
  @Column({ type: 'varchar', length: 50, nullable: true })
  invoiceNumber!: string | null;

  /** The supplier's own invoice reference (paper number). */
  @Column({ type: 'varchar', length: 100, nullable: true })
  supplierInvoiceNumber!: string | null;

  @Index()
  @Column({ type: 'date' })
  invoiceDate!: string;

  @Index()
  @Column({ type: 'uuid' })
  supplierId!: string;

  @Column({ type: 'uuid', nullable: true })
  branchId!: string | null;

  @Column({ type: 'uuid' })
  warehouseId!: string;

  @Column({ type: 'uuid' })
  fiscalYearId!: string;

  @Column({ type: 'uuid' })
  accountingPeriodId!: string;

  @Column({ type: 'enum', enum: PurchasePaymentType, default: PurchasePaymentType.CREDIT })
  paymentType!: PurchasePaymentType;

  /** Cash/bank account for a CASH purchase (null for CREDIT). */
  @Column({ type: 'uuid', nullable: true })
  cashAccountId!: string | null;

  /** The exact treasury / bank a CASH purchase pays from (several can share one GL
   *  account). Null on older invoices → resolved from `cashAccountId` + branch. */
  @Column({ type: 'uuid', nullable: true })
  treasuryId!: string | null;

  @Column({ type: 'uuid', nullable: true })
  bankAccountId!: string | null;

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
  @Column({ type: 'enum', enum: PurchaseInvoiceStatus, default: PurchaseInvoiceStatus.DRAFT })
  status!: PurchaseInvoiceStatus;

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

  /** Landed expenses (مصاريف محمّلة: freight, loading …) paid from a treasury / bank
   *  through a payment voucher at posting and spread onto the lines' cost. They are
   *  NOT part of `totalAmount` (the supplier is owed the goods only). */
  @Column({ type: 'json', nullable: true })
  landedExpenses!: PurchaseLandedExpense[] | null;

  @OneToMany(() => PurchaseInvoiceItem, (item) => item.purchaseInvoice, {
    cascade: true,
  })
  items!: PurchaseInvoiceItem[];

  // ── Audit ──
  @Column({ type: 'uuid', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'uuid', nullable: true })
  updatedBy!: string | null;

  @Column({ type: 'uuid', nullable: true })
  deletedBy!: string | null;
}
