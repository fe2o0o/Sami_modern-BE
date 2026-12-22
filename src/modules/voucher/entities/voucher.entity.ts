import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../../shared/entities/base.entity';
import { numericTransformer } from '../../../shared/transformers/numeric.transformer';
import {
  VoucherPartyType,
  VoucherPaymentMethod,
  VoucherStatus,
  VoucherType,
} from '../enums/voucher.enum';

/**
 * A receipt (from a customer) or payment (to a supplier) voucher. Once POSTED it
 * produces exactly one journal entry, moves the party subledger and moves the
 * treasury/bank subledger — all in one transaction. On-account: it settles the
 * party's overall balance, not specific invoices. A DRAFT has no effect. POSTED
 * and REVERSED are immutable.
 */
@Entity('vouchers')
export class Voucher extends BaseEntity {
  /** Assigned on posting: RV-2026-000001 (receipt) / PV-2026-000001 (payment). */
  @Index({ unique: true })
  @Column({ type: 'varchar', length: 50, nullable: true })
  voucherNumber!: string | null;

  @Index()
  @Column({ type: 'enum', enum: VoucherType })
  type!: VoucherType;

  @Index()
  @Column({ type: 'date' })
  voucherDate!: string;

  /** What the cash moves against: a customer/supplier subledger, or a GL account. */
  @Column({ type: 'enum', enum: VoucherPartyType, default: VoucherPartyType.SUPPLIER })
  partyType!: VoucherPartyType;

  /** Customer (RECEIPT) or supplier (PAYMENT) id — null when partyType = ACCOUNT. */
  @Index()
  @Column({ type: 'uuid', nullable: true })
  partyId!: string | null;

  /** The GL account hit directly when partyType = ACCOUNT (e.g. an expense). */
  @Column({ type: 'uuid', nullable: true })
  accountId!: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  partyName!: string | null;

  @Column({ type: 'enum', enum: VoucherPaymentMethod })
  paymentMethod!: VoucherPaymentMethod;

  @Column({ type: 'uuid', nullable: true })
  treasuryId!: string | null;

  @Column({ type: 'uuid', nullable: true })
  bankAccountId!: string | null;

  /** DIRECT only — the other side of the transfer: the supplier paid (on a
   *  receipt) or the customer who paid (on a payment). */
  @Column({ type: 'uuid', nullable: true })
  counterpartyId!: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  counterpartyName!: string | null;

  @Column({ type: 'decimal', precision: 18, scale: 2, default: 0, transformer: numericTransformer })
  amount!: number;

  /** ACCOUNT voucher on a revenue / expense account: who spent / earned it. */
  @Column({ type: 'uuid', nullable: true })
  costCenterId!: string | null;

  @Column({ type: 'uuid' })
  fiscalYearId!: string;

  @Column({ type: 'uuid' })
  accountingPeriodId!: string;

  @Column({ type: 'uuid', nullable: true })
  branchId!: string | null;

  /** Cheque/transfer reference, if any. */
  @Column({ type: 'varchar', length: 100, nullable: true })
  reference!: string | null;

  @Column({ type: 'text', nullable: true })
  notes!: string | null;

  @Index()
  @Column({ type: 'enum', enum: VoucherStatus, default: VoucherStatus.DRAFT })
  status!: VoucherStatus;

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

  /** Created BY another document (e.g. a purchase invoice's landed expense): it is
   *  posted and reversed only with that document, never edited on its own. */
  @Column({ type: 'varchar', length: 40, nullable: true })
  sourceType!: string | null;

  @Column({ type: 'varchar', length: 36, nullable: true })
  sourceId!: string | null;

  @Column({ type: 'varchar', length: 50, nullable: true })
  sourceNumber!: string | null;

  // ── Audit ──
  @Column({ type: 'uuid', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'uuid', nullable: true })
  updatedBy!: string | null;

  @Column({ type: 'uuid', nullable: true })
  deletedBy!: string | null;
}
