import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { isWithinBranchScope } from "../../common/utils/branch-scope.util";
import { Voucher } from './entities/voucher.entity';
import {
  VoucherPartyType,
  VoucherPaymentMethod,
  VoucherStatus,
  VoucherType,
} from './enums/voucher.enum';
import { ReverseVoucherDto } from './dto/reverse-voucher.dto';
import { AccountingSetting } from '../accounting-setting/entities/accounting-setting.entity';
import { Treasury } from '../treasury/entities/treasury.entity';
import { BankAccount } from '../bank-account/entities/bank-account.entity';
import { FiscalYear } from '../fiscal-year/entities/fiscal-year.entity';
import { AccountingPeriod } from '../accounting-period/entities/accounting-period.entity';
import { SequenceService } from '../sequence/sequence.service';
import { CustomerLedgerService } from '../customer/customer-ledger.service';
import { CustomerTransactionType } from '../customer/enums/customer-transaction.enum';
import { SupplierLedgerService } from '../supplier/supplier-ledger.service';
import { SupplierTransactionType } from '../supplier/enums/supplier-transaction.enum';
import { TreasuryLedgerService } from '../treasury/treasury-ledger.service';
import { TreasuryTransactionType } from '../treasury/enums/treasury-transaction.enum';
import { BankLedgerService } from '../bank-account/bank-ledger.service';
import { BankTransactionType } from '../bank-account/enums/bank-transaction.enum';
import {
  JournalEntryService,
  JournalLineInput,
} from '../journal-entry/journal-entry.service';
import { JournalSourceType } from '../journal-entry/enums/journal-entry.enum';
import { buildReversalLines } from '../journal-entry/journal-entry.rules';

/** The cash/bank GL account + branch a voucher moves through. */
interface CashLeg {
  accountId: string;
  branchId: string | null;
  label: string;
}

/**
 * Owns the accounting/subledger side-effects of a voucher. Posting and reversal
 * each run inside ONE transaction: the journal entry, the party subledger
 * (customer/supplier) and the treasury/bank subledger all move together, or
 * nothing does. Journal rows go only through the central JournalEntryService.
 */
@Injectable()
export class VoucherPostingService {
  constructor(
    private readonly sequenceService: SequenceService,
    private readonly journalService: JournalEntryService,
    private readonly customerLedger: CustomerLedgerService,
    private readonly supplierLedger: SupplierLedgerService,
    private readonly treasuryLedger: TreasuryLedgerService,
    private readonly bankLedger: BankLedgerService,
    private readonly dataSource: DataSource,
  ) {}

  // =========================================================
  // POST
  // =========================================================
  async post(id: string, actorId?: string, branchScope: string[] | null = null): Promise<Voucher> {
    return this.dataSource.transaction((manager) => this.postWithin(manager, id, actorId, branchScope));
  }

  /** Post inside the caller's transaction. A voucher created by another document
   *  (`sourceType`) is posted only by that document (`fromSource`). */
  async postWithin(
    manager: EntityManager,
    id: string,
    actorId?: string,
    branchScope: string[] | null = null,
    fromSource = false,
  ): Promise<Voucher> {
    const voucher = await this.lock(manager, id);
    if (voucher.sourceType && !fromSource) {
      throw new BadRequestException('هذا السند ناتج عن مستند آخر ويُرحَّل معه');
    }
    if (!isWithinBranchScope(voucher.branchId, branchScope)) {
      throw new NotFoundException('لم يتم العثور على السند');
    }
    if (voucher.status !== VoucherStatus.DRAFT) {
      throw new BadRequestException('لا يمكن ترحيل سند غير مسودة');
    }
    if (voucher.amount <= 0) throw new BadRequestException('المبلغ يجب أن يكون أكبر من صفر');

    const { fiscalYear } = await this.assertOpenPostingContext(
      voucher.fiscalYearId, voucher.accountingPeriodId, voucher.voucherDate, manager,
    );
    const settings = await manager.getRepository(AccountingSetting).findOne({ where: {} });
    if (!settings) throw new BadRequestException('يجب ضبط إعدادات المحاسبة أولاً');

    if (voucher.paymentMethod === VoucherPaymentMethod.DIRECT) {
      return this.postDirect(manager, voucher, fiscalYear, settings, actorId);
    }

    const cash = await this.resolveCashLeg(voucher, manager);
    const controlAccount = this.resolveControlAccount(voucher, settings);
    const branchId = voucher.branchId ?? cash.branchId;

    const prefix = voucher.type === VoucherType.RECEIPT ? 'RV' : 'PV';
    const voucherNumber = await this.sequenceService.nextDocumentNumber(prefix, fiscalYear, manager);
    const sourceType =
      voucher.type === VoucherType.RECEIPT
        ? JournalSourceType.RECEIPT_VOUCHER
        : JournalSourceType.PAYMENT_VOUCHER;
    // The voucher's notes go into the narration so they show on every statement
    // (party, treasury / bank, journal) — capped to the 500-char ledger columns.
    const notes = voucher.notes?.trim().replace(/\s+/g, ' ');
    const description = `${voucher.type === VoucherType.RECEIPT ? 'سند قبض' : 'سند صرف'} ${voucherNumber} — ${voucher.partyName ?? ''}${notes ? ` — ${notes}` : ''}`.slice(0, 500);

    // Journal: RECEIPT → DR cash / CR customer-control; PAYMENT → DR supplier-control / CR cash.
    // Each line carries its dimension: the cash line the treasury / bank it moved
    // through, the control line the customer / supplier (H1 / M4).
    const cashDims = this.cashDims(voucher);
    const partyDims = this.partyDims(voucher);
    const lines: JournalLineInput[] =
      voucher.type === VoucherType.RECEIPT
        ? [
            { accountId: cash.accountId, debit: voucher.amount, credit: 0, description, ...cashDims },
            { accountId: controlAccount, debit: 0, credit: voucher.amount, description, ...partyDims },
          ]
        : [
            { accountId: controlAccount, debit: voucher.amount, credit: 0, description, ...partyDims },
            { accountId: cash.accountId, debit: 0, credit: voucher.amount, description, ...cashDims },
          ];
    const journalEntry = await this.journalService.createSystemJournalEntry(
      {
        sourceType,
        sourceId: voucher.id,
        sourceNumber: voucherNumber,
        entryDate: voucher.voucherDate,
        fiscalYearId: voucher.fiscalYearId,
        accountingPeriodId: voucher.accountingPeriodId,
        branchId,
        description,
        lines,
        actorId,
      },
      manager,
    );

    // Party subledger (skipped for an ACCOUNT voucher — it has no party).
    // Money in from the party → credit its account; money out to it → debit.
    const isReceipt = voucher.type === VoucherType.RECEIPT;
    const partyDebit = isReceipt ? 0 : voucher.amount;
    const partyCredit = isReceipt ? voucher.amount : 0;
    if (voucher.partyType === VoucherPartyType.CUSTOMER) {
      await this.customerLedger.record(
        {
          customerId: voucher.partyId!,
          transactionDate: voucher.voucherDate,
          type: isReceipt ? CustomerTransactionType.RECEIPT : CustomerTransactionType.PAYMENT,
          sourceType,
          sourceId: voucher.id,
          sourceNumber: voucherNumber,
          debit: partyDebit,
          credit: partyCredit,
          description,
          actorId,
        },
        manager,
      );
    } else if (voucher.partyType === VoucherPartyType.SUPPLIER) {
      await this.supplierLedger.record(
        {
          supplierId: voucher.partyId!,
          transactionDate: voucher.voucherDate,
          type: isReceipt ? SupplierTransactionType.RECEIPT : SupplierTransactionType.PAYMENT,
          sourceType,
          sourceId: voucher.id,
          sourceNumber: voucherNumber,
          debit: partyDebit,
          credit: partyCredit,
          description,
          actorId,
        },
        manager,
      );
    }

    // Treasury / bank subledger (RECEIPT = money in = debit; PAYMENT = out = credit).
    await this.recordCashLeg(voucher, {
      debit: isReceipt ? voucher.amount : 0,
      credit: isReceipt ? 0 : voucher.amount,
      typeReceipt: isReceipt,
      sourceType,
      sourceNumber: voucherNumber,
      journalEntryId: journalEntry.id,
      description,
      actorId,
    }, manager);

    voucher.voucherNumber = voucherNumber;
    voucher.status = VoucherStatus.POSTED;
    voucher.journalEntryId = journalEntry.id;
    voucher.postedAt = new Date();
    voucher.postedBy = actorId ?? null;
    voucher.updatedBy = actorId ?? null;

    await manager.getRepository(Voucher).save(voucher);
    return this.reload(manager, id);
  }

  // =========================================================
  // REVERSE
  // =========================================================
  async reverse(id: string, dto: ReverseVoucherDto, actorId?: string, branchScope: string[] | null = null): Promise<Voucher> {
    return this.dataSource.transaction((manager) => this.reverseWithin(manager, id, dto, actorId, branchScope));
  }

  /** Reverse inside the caller's transaction. A voucher created by another document
   *  is reversed only together with that document (`fromSource`). */
  async reverseWithin(
    manager: EntityManager,
    id: string,
    dto: ReverseVoucherDto,
    actorId?: string,
    branchScope: string[] | null = null,
    fromSource = false,
  ): Promise<Voucher> {
    const voucher = await this.lock(manager, id);
    if (voucher.sourceType && !fromSource) {
      throw new BadRequestException(`هذا السند ناتج عن ${voucher.sourceNumber ? `فاتورة ${voucher.sourceNumber}` : 'مستند آخر'} — يُعكس بعكس المستند نفسه`);
    }
    if (!isWithinBranchScope(voucher.branchId, branchScope)) {
      throw new NotFoundException('لم يتم العثور على السند');
    }
    if (voucher.status === VoucherStatus.REVERSED) {
      throw new ConflictException('السند معكوس بالفعل');
    }
    if (voucher.status !== VoucherStatus.POSTED) {
      throw new BadRequestException('لا يمكن عكس سند غير مُرحّل');
    }

    const period = await this.getOpenPeriod(dto.accountingPeriodId, manager);
    this.assertDateWithin(dto.reversalDate, period.startDate, period.endDate,
      'تاريخ العكس خارج نطاق الفترة المحاسبية المختارة');

    const original = voucher.journalEntryId
      ? await this.journalService.findWithLines(voucher.journalEntryId)
      : null;
    if (!original) throw new BadRequestException('تعذّر إيجاد القيد الأصلي للسند');

    const direct = voucher.paymentMethod === VoucherPaymentMethod.DIRECT;
    const branchId = direct ? voucher.branchId : voucher.branchId ?? (await this.resolveCashLeg(voucher, manager)).branchId;

    // Same dimensions as the original lines (treasury / bank, customer / supplier).
    const reversalLines: JournalLineInput[] = buildReversalLines(original.lines, 'عكس سند');
    const reversalEntry = await this.journalService.createSystemJournalEntry(
      {
        sourceType:
          voucher.type === VoucherType.RECEIPT
            ? JournalSourceType.RECEIPT_VOUCHER
            : JournalSourceType.PAYMENT_VOUCHER,
        sourceId: voucher.id,
        sourceNumber: voucher.voucherNumber,
        entryDate: dto.reversalDate,
        fiscalYearId: period.fiscalYearId,
        accountingPeriodId: period.id,
        branchId,
        description: `عكس ${voucher.type === VoucherType.RECEIPT ? 'سند قبض' : 'سند صرف'} ${voucher.voucherNumber ?? ''} — ${dto.reason}`,
        reversalOfJournalEntryId: original.id,
        lines: reversalLines,
        actorId,
      },
      manager,
    );
    await this.journalService.markEntryReversed(original.id, reversalEntry.id, dto.reason, actorId, manager);

    const notes = voucher.notes?.trim().replace(/\s+/g, ' ');
    const desc = `عكس ${voucher.type === VoucherType.RECEIPT ? 'سند قبض' : 'سند صرف'} ${voucher.voucherNumber ?? ''}${notes ? ` — ${notes}` : ''}`.slice(0, 500);
    // Reverse the party subledger (none for an ACCOUNT voucher). A direct
    // transfer moved both a customer and a supplier, and no cash.
    if (direct) {
      const { customerId, supplierId } = this.directParties(voucher);
      const st = voucher.type === VoucherType.RECEIPT ? JournalSourceType.RECEIPT_VOUCHER : JournalSourceType.PAYMENT_VOUCHER;
      await this.customerLedger.record(
        {
          customerId, transactionDate: dto.reversalDate, type: CustomerTransactionType.REVERSAL,
          sourceType: st, sourceId: voucher.id, sourceNumber: voucher.voucherNumber,
          debit: voucher.amount, credit: 0, description: desc, actorId,
        },
        manager,
      );
      await this.supplierLedger.record(
        {
          supplierId, transactionDate: dto.reversalDate, type: SupplierTransactionType.REVERSAL,
          sourceType: st, sourceId: voucher.id, sourceNumber: voucher.voucherNumber,
          debit: 0, credit: voucher.amount, description: desc, actorId,
        },
        manager,
      );
    } else if (voucher.partyType !== VoucherPartyType.ACCOUNT) {
      // Opposite of the original party row.
      const wasIn = voucher.type === VoucherType.RECEIPT;
      const row = {
        transactionDate: dto.reversalDate,
        sourceType: wasIn ? JournalSourceType.RECEIPT_VOUCHER : JournalSourceType.PAYMENT_VOUCHER,
        sourceId: voucher.id,
        sourceNumber: voucher.voucherNumber,
        debit: wasIn ? voucher.amount : 0,
        credit: wasIn ? 0 : voucher.amount,
        description: desc,
        actorId,
      };
      if (voucher.partyType === VoucherPartyType.CUSTOMER) {
        await this.customerLedger.record({ customerId: voucher.partyId!, type: CustomerTransactionType.REVERSAL, ...row }, manager);
      } else {
        await this.supplierLedger.record({ supplierId: voucher.partyId!, type: SupplierTransactionType.REVERSAL, ...row }, manager);
      }
    }

    // Reverse the treasury/bank subledger (opposite of the original leg).
    const wasReceipt = voucher.type === VoucherType.RECEIPT;
    if (!direct) await this.recordCashLeg(voucher, {
      debit: wasReceipt ? 0 : voucher.amount,
      credit: wasReceipt ? voucher.amount : 0,
      typeReceipt: wasReceipt,
      reversal: true,
      sourceType: wasReceipt ? JournalSourceType.RECEIPT_VOUCHER : JournalSourceType.PAYMENT_VOUCHER,
      sourceNumber: voucher.voucherNumber,
      journalEntryId: reversalEntry.id,
      description: desc,
      actorId,
      transactionDate: dto.reversalDate,
    }, manager);

    voucher.status = VoucherStatus.REVERSED;
    voucher.reversedAt = new Date();
    voucher.reversedBy = actorId ?? null;
    voucher.reversalReason = dto.reason;
    voucher.reversalJournalEntryId = reversalEntry.id;
    voucher.updatedBy = actorId ?? null;

    await manager.getRepository(Voucher).save(voucher);
    return this.reload(manager, id);
  }

  // =========================================================
  // DIRECT TRANSFER (customer → supplier, no treasury/bank)
  // =========================================================
  /**
   * The customer paid the supplier straight away: DR supplier-control / CR
   * customer-control, a receipt in the customer's statement and a payment in the
   * supplier's — the same voucher number on both. No cash subledger moves.
   */
  private async postDirect(
    manager: EntityManager,
    voucher: Voucher,
    fiscalYear: FiscalYear,
    settings: AccountingSetting,
    actorId?: string,
  ): Promise<Voucher> {
    if (!settings.customerControlAccountId) {
      throw new BadRequestException('حساب مراقبة العملاء غير محدد في إعدادات المحاسبة');
    }
    if (!settings.supplierControlAccountId) {
      throw new BadRequestException('حساب مراقبة الموردين غير محدد في إعدادات المحاسبة');
    }
    const { customerId, supplierId, customerName, supplierName } = this.directParties(voucher);
    const isReceipt = voucher.type === VoucherType.RECEIPT;
    const prefix = isReceipt ? 'RV' : 'PV';
    const voucherNumber = await this.sequenceService.nextDocumentNumber(prefix, fiscalYear, manager);
    const sourceType = isReceipt ? JournalSourceType.RECEIPT_VOUCHER : JournalSourceType.PAYMENT_VOUCHER;
    const notes = voucher.notes?.trim().replace(/\s+/g, ' ');
    const description = `تحويل مباشر ${voucherNumber} — من العميل ${customerName} إلى المورّد ${supplierName}${notes ? ` — ${notes}` : ''}`.slice(0, 500);

    const journalEntry = await this.journalService.createSystemJournalEntry(
      {
        sourceType,
        sourceId: voucher.id,
        sourceNumber: voucherNumber,
        entryDate: voucher.voucherDate,
        fiscalYearId: voucher.fiscalYearId,
        accountingPeriodId: voucher.accountingPeriodId,
        branchId: voucher.branchId,
        description,
        lines: [
          { accountId: settings.supplierControlAccountId, debit: voucher.amount, credit: 0, description, supplierId },
          { accountId: settings.customerControlAccountId, debit: 0, credit: voucher.amount, description, customerId },
        ],
        actorId,
      },
      manager,
    );
    await this.customerLedger.record(
      {
        customerId, transactionDate: voucher.voucherDate, type: CustomerTransactionType.RECEIPT,
        sourceType, sourceId: voucher.id, sourceNumber: voucherNumber,
        debit: 0, credit: voucher.amount, description, actorId,
      },
      manager,
    );
    await this.supplierLedger.record(
      {
        supplierId, transactionDate: voucher.voucherDate, type: SupplierTransactionType.PAYMENT,
        sourceType, sourceId: voucher.id, sourceNumber: voucherNumber,
        debit: voucher.amount, credit: 0, description, actorId,
      },
      manager,
    );

    voucher.voucherNumber = voucherNumber;
    voucher.status = VoucherStatus.POSTED;
    voucher.journalEntryId = journalEntry.id;
    voucher.postedAt = new Date();
    voucher.postedBy = actorId ?? null;
    voucher.updatedBy = actorId ?? null;
    await manager.getRepository(Voucher).save(voucher);
    return this.reload(manager, voucher.id);
  }

  /** The customer (the voucher's party) and the supplier it paid (the counterparty). */
  private directParties(voucher: Voucher) {
    if (!voucher.partyId || !voucher.counterpartyId || voucher.partyType !== VoucherPartyType.CUSTOMER) {
      throw new BadRequestException('التحويل المباشر يحتاج عميلاً ومورّداً');
    }
    return {
      customerId: voucher.partyId,
      supplierId: voucher.counterpartyId,
      customerName: voucher.partyName ?? '',
      supplierName: voucher.counterpartyName ?? '',
    };
  }

  // =========================================================
  // HELPERS
  // =========================================================
  /** The cashbook the voucher moved through, for its cash journal line. */
  private cashDims(voucher: Voucher): Pick<JournalLineInput, 'treasuryId' | 'bankAccountId'> {
    return voucher.paymentMethod === VoucherPaymentMethod.TREASURY
      ? { treasuryId: voucher.treasuryId }
      : { bankAccountId: voucher.bankAccountId };
  }

  /** The party of the control-account line (none for an ACCOUNT voucher). */
  private partyDims(voucher: Voucher): Pick<JournalLineInput, 'customerId' | 'supplierId' | 'costCenterId'> {
    if (voucher.partyType === VoucherPartyType.CUSTOMER) return { customerId: voucher.partyId };
    if (voucher.partyType === VoucherPartyType.SUPPLIER) return { supplierId: voucher.partyId };
    // ACCOUNT voucher: the center chosen on it (else the account's default, filled by the journal engine).
    return { costCenterId: voucher.costCenterId ?? null };
  }

  private resolveControlAccount(voucher: Voucher, settings: AccountingSetting): string {
    // An ACCOUNT voucher hits the chosen GL account directly (expense/income).
    if (voucher.partyType === VoucherPartyType.ACCOUNT) {
      if (!voucher.accountId) throw new BadRequestException('حساب السند غير محدد');
      return voucher.accountId;
    }
    if (voucher.partyType === VoucherPartyType.CUSTOMER) {
      if (!settings.customerControlAccountId) {
        throw new BadRequestException('حساب مراقبة العملاء غير محدد في إعدادات المحاسبة');
      }
      return settings.customerControlAccountId;
    }
    if (!settings.supplierControlAccountId) {
      throw new BadRequestException('حساب مراقبة الموردين غير محدد في إعدادات المحاسبة');
    }
    return settings.supplierControlAccountId;
  }

  private async resolveCashLeg(voucher: Voucher, manager: EntityManager): Promise<CashLeg> {
    if (voucher.paymentMethod === VoucherPaymentMethod.TREASURY) {
      const t = await manager.getRepository(Treasury).findOne({ where: { id: voucher.treasuryId ?? '' } });
      if (!t) throw new NotFoundException('الخزينة غير موجودة');
      return { accountId: t.accountId, branchId: t.branchId, label: t.name };
    }
    const b = await manager.getRepository(BankAccount).findOne({ where: { id: voucher.bankAccountId ?? '' } });
    if (!b) throw new NotFoundException('الحساب البنكي غير موجود');
    // A bank account may serve many branches (or none), so it has no single
    // branch — the voucher's own branch is used (see caller: voucher.branchId ?? …).
    return { accountId: b.accountId, branchId: null, label: `${b.bankName} - ${b.accountName}` };
  }

  private async recordCashLeg(
    voucher: Voucher,
    opts: {
      debit: number;
      credit: number;
      typeReceipt: boolean;
      reversal?: boolean;
      sourceType: string;
      sourceNumber: string | null;
      journalEntryId: string;
      description: string;
      actorId?: string;
      transactionDate?: string;
    },
    manager: EntityManager,
  ): Promise<void> {
    const transactionDate = opts.transactionDate ?? voucher.voucherDate;
    const base = {
      transactionDate,
      sourceType: opts.sourceType,
      sourceId: voucher.id,
      sourceNumber: opts.sourceNumber,
      debit: opts.debit,
      credit: opts.credit,
      description: opts.description,
      journalEntryId: opts.journalEntryId,
      actorId: opts.actorId,
    };
    if (voucher.paymentMethod === VoucherPaymentMethod.TREASURY) {
      const type = opts.reversal
        ? TreasuryTransactionType.REVERSAL
        : opts.typeReceipt
          ? TreasuryTransactionType.RECEIPT
          : TreasuryTransactionType.PAYMENT;
      await this.treasuryLedger.record({ treasuryId: voucher.treasuryId!, type, ...base }, manager);
    } else {
      const type = opts.reversal
        ? BankTransactionType.REVERSAL
        : opts.typeReceipt
          ? BankTransactionType.RECEIPT
          : BankTransactionType.PAYMENT;
      await this.bankLedger.record({ bankAccountId: voucher.bankAccountId!, type, ...base }, manager);
    }
  }

  private async lock(manager: EntityManager, id: string): Promise<Voucher> {
    const voucher = await manager.findOne(Voucher, {
      where: { id },
      lock: { mode: 'pessimistic_write' },
    });
    if (!voucher) throw new NotFoundException('لم يتم العثور على السند');
    return voucher;
  }

  private reload(manager: EntityManager, id: string): Promise<Voucher> {
    return manager.findOne(Voucher, { where: { id } }) as Promise<Voucher>;
  }

  private async assertOpenPostingContext(
    fiscalYearId: string,
    accountingPeriodId: string,
    entryDate: string,
    manager: EntityManager,
  ): Promise<{ fiscalYear: FiscalYear; period: AccountingPeriod }> {
    const fiscalYear = await manager.getRepository(FiscalYear).findOne({ where: { id: fiscalYearId } });
    if (!fiscalYear) throw new NotFoundException('السنة المالية غير موجودة');
    if (fiscalYear.isClosed) throw new BadRequestException('السنة المالية مغلقة');
    const period = await manager.getRepository(AccountingPeriod).findOne({ where: { id: accountingPeriodId } });
    if (!period) throw new NotFoundException('الفترة المحاسبية غير موجودة');
    if (period.fiscalYearId !== fiscalYear.id) {
      throw new BadRequestException('الفترة المحاسبية لا تتبع السنة المالية المختارة');
    }
    if (period.isClosed) throw new BadRequestException('لا يمكن الترحيل إلى فترة محاسبية مغلقة');
    this.assertDateWithin(entryDate, period.startDate, period.endDate, 'تاريخ السند خارج نطاق الفترة المحاسبية');
    return { fiscalYear, period };
  }

  private async getOpenPeriod(id: string, manager: EntityManager): Promise<AccountingPeriod> {
    const period = await manager.getRepository(AccountingPeriod).findOne({ where: { id } });
    if (!period) throw new NotFoundException('الفترة المحاسبية للعكس غير موجودة');
    if (period.isClosed) throw new BadRequestException('الفترة المحاسبية للعكس مغلقة، يرجى اختيار فترة مفتوحة');
    return period;
  }

  private assertDateWithin(date: string, start: string, end: string, message: string): void {
    const d = new Date(date).getTime();
    if (d < new Date(start).getTime() || d > new Date(end).getTime()) {
      throw new BadRequestException(message);
    }
  }
}
