import { BadRequestException, Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { Treasury } from '../treasury/entities/treasury.entity';
import { BankAccount } from '../bank-account/entities/bank-account.entity';
import { TreasuryLedgerService } from '../treasury/treasury-ledger.service';
import { TreasuryTransactionType } from '../treasury/enums/treasury-transaction.enum';
import { BankLedgerService } from '../bank-account/bank-ledger.service';
import { BankTransactionType } from '../bank-account/enums/bank-transaction.enum';
import { tagCashJournalLine } from '../journal-entry/cash-line-tag';

/** Which cash document is driving the movement (picks the subledger label + side). */
export type CashDocumentKind =
  | 'sale_invoice'
  | 'purchase_invoice'
  | 'sale_return'
  | 'purchase_return';

export interface CashSubledgerInput {
  /** The GL cash/bank account the document settles through. */
  cashAccountId: string | null | undefined;
  /** The exact treasury / bank when several share one GL account (otherwise it is
   *  resolved from `cashAccountId` + `branchId`). */
  treasuryId?: string | null;
  bankAccountId?: string | null;
  /** The document's branch: picks its own treasury when only the GL account is known. */
  branchId?: string | null;
  documentKind: CashDocumentKind;
  amount: number;
  /** When true, records the OPPOSITE side (used on document reversal). */
  reversal?: boolean;
  transactionDate: string;
  sourceType: string;
  sourceId: string;
  sourceNumber: string | null;
  /** The document's own journal entry — linked for traceability, never re-posted. */
  journalEntryId: string | null;
  description: string;
  actorId?: string;
}

/**
 * Mirrors the cash/bank leg of a CASH sales/purchase invoice (or return) into the
 * operational treasury/bank subledger so it shows up in the cashbox statement —
 * WITHOUT creating any journal entry (the source document's own journal already
 * debits/credits the cash GL account; a second journal would double-count).
 *
 * The operational treasury/bank is the one the document names; else it is resolved
 * from the GL cash account (see `resolveCashbox` — branch-aware, refuses when
 * ambiguous). If the cash account maps to no treasury/bank (a plain GL cash
 * account), this is a safe no-op — the general ledger is still correct.
 *
 * Every method receives the caller's transaction `manager`, so the subledger row
 * commits atomically with the rest of the posting.
 */
@Injectable()
export class CashSubledgerService {
  constructor(
    private readonly treasuryLedger: TreasuryLedgerService,
    private readonly bankLedger: BankLedgerService,
  ) {}

  async record(input: CashSubledgerInput, manager: EntityManager): Promise<void> {
    if (!input.cashAccountId || input.amount <= 0) return;

    const reversal = input.reversal ?? false;
    const inflow = this.isInflow(input.documentKind, reversal);
    const base = {
      transactionDate: input.transactionDate,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      sourceNumber: input.sourceNumber,
      debit: inflow ? input.amount : 0,
      credit: inflow ? 0 : input.amount,
      description: input.description,
      journalEntryId: input.journalEntryId,
      actorId: input.actorId,
    };

    const box: { kind: 'treasury' | 'bank'; id: string } | null = input.bankAccountId
      ? { kind: 'bank', id: input.bankAccountId }
      : input.treasuryId
        ? { kind: 'treasury', id: input.treasuryId }
        : await this.resolveCashbox(input, manager);
    // else (null): GL cash account not tied to an operational treasury/bank — nothing to mirror.
    if (!box) return;

    if (box.kind === 'treasury') {
      await this.treasuryLedger.record(
        { treasuryId: box.id, type: this.treasuryType(input.documentKind, reversal), ...base },
        manager,
      );
    } else {
      await this.bankLedger.record(
        { bankAccountId: box.id, type: this.bankType(inflow, reversal), ...base },
        manager,
      );
    }
    // The document's cash journal line names the same cashbook (H1).
    await tagCashJournalLine(manager, {
      journalEntryId: input.journalEntryId,
      treasuryId: box.kind === 'treasury' ? box.id : null,
      bankAccountId: box.kind === 'bank' ? box.id : null,
      amount: input.amount,
      moneyIn: inflow,
    });
  }


  /**
   * The cashbook of a document that names only its GL cash account (older documents,
   * or a cash account picked without a treasury). Several treasuries / banks can share
   * one GL account, so the first one found is NOT good enough:
   *  - a reversal goes back to the cashbook the original movement was recorded in;
   *  - otherwise the document's branch decides (its one treasury on that account);
   *  - more than one candidate → refused, the user must pick the treasury / bank.
   * Null → the account is a plain GL cash account (nothing to mirror).
   */
  private async resolveCashbox(
    input: CashSubledgerInput,
    manager: EntityManager,
  ): Promise<{ kind: 'treasury' | 'bank'; id: string } | null> {
    const accountId = input.cashAccountId as string;

    if (input.reversal) {
      const [t]: { id: string }[] = await manager.query(
        `SELECT tt.treasury_id AS id FROM treasury_transactions tt
           JOIN treasuries t ON t.id = tt.treasury_id
          WHERE tt.source_id = ? AND tt.source_type = ? AND tt.type <> ? AND t.account_id = ? AND tt.deleted_at IS NULL
          ORDER BY tt.created_at LIMIT 1`,
        [input.sourceId, input.sourceType, TreasuryTransactionType.REVERSAL, accountId],
      );
      if (t) return { kind: 'treasury', id: t.id };
      const [b]: { id: string }[] = await manager.query(
        `SELECT bt.bank_account_id AS id FROM bank_transactions bt
           JOIN bank_accounts b ON b.id = bt.bank_account_id
          WHERE bt.source_id = ? AND bt.source_type = ? AND bt.type <> ? AND b.account_id = ? AND bt.deleted_at IS NULL
          ORDER BY bt.created_at LIMIT 1`,
        [input.sourceId, input.sourceType, BankTransactionType.REVERSAL, accountId],
      );
      if (b) return { kind: 'bank', id: b.id };
      // The original was never mirrored (plain GL account then) → nothing to undo.
      return null;
    }

    const treasuries = await manager.getRepository(Treasury).find({ where: { accountId, isActive: true } });
    if (treasuries.length) {
      if (treasuries.length === 1) return { kind: 'treasury', id: treasuries[0].id };
      const inBranch = input.branchId ? treasuries.filter((t) => t.branchId === input.branchId) : [];
      if (inBranch.length === 1) return { kind: 'treasury', id: inBranch[0].id };
      throw new BadRequestException(
        `أكثر من خزنة تستخدم حساب النقدية المختار${inBranch.length > 1 ? ' في فرع المستند' : ''} (${(inBranch.length > 1 ? inBranch : treasuries).map((t) => t.name).join('، ')}) — اختر الخزنة`,
      );
    }

    const banks = await manager.getRepository(BankAccount).find({ where: { accountId, isActive: true } });
    if (banks.length === 1) return { kind: 'bank', id: banks[0].id };
    if (banks.length > 1) {
      throw new BadRequestException(
        `أكثر من حساب بنكي يستخدم الحساب المختار (${banks.map((b) => b.bankName).join('، ')}) — اختر الحساب البنكي`,
      );
    }
    return null;
  }

  /** Natural money direction of each document, flipped on reversal. */
  private isInflow(kind: CashDocumentKind, reversal: boolean): boolean {
    // Money IN: cash sale, cash purchase-return (supplier refunds us).
    // Money OUT: cash purchase, cash sale-return (we refund the customer).
    const naturalInflow = kind === 'sale_invoice' || kind === 'purchase_return';
    return reversal ? !naturalInflow : naturalInflow;
  }

  private treasuryType(kind: CashDocumentKind, reversal: boolean): TreasuryTransactionType {
    if (reversal) return TreasuryTransactionType.REVERSAL;
    switch (kind) {
      case 'sale_invoice':
        return TreasuryTransactionType.CASH_SALE;
      case 'purchase_invoice':
        return TreasuryTransactionType.CASH_PURCHASE;
      case 'sale_return':
        return TreasuryTransactionType.CASH_SALE_RETURN;
      case 'purchase_return':
        return TreasuryTransactionType.CASH_PURCHASE_RETURN;
    }
  }

  private bankType(inflow: boolean, reversal: boolean): BankTransactionType {
    if (reversal) return BankTransactionType.REVERSAL;
    return inflow ? BankTransactionType.RECEIPT : BankTransactionType.PAYMENT;
  }
}
