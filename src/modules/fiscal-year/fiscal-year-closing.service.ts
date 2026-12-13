import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource, EntityManager, In } from 'typeorm';
import { FiscalYear } from './entities/fiscal-year.entity';
import { AccountingPeriod } from '../accounting-period/entities/accounting-period.entity';
import { AccountingSetting } from '../accounting-setting/entities/accounting-setting.entity';
import { ChartOfAccount } from '../chart-of-account/entities/chart-of-account.entity';
import { AccountType } from '../chart-of-account/enums/account.enum';
import { Branch } from '../branch/entities/branch.entity';
import { JournalEntry } from '../journal-entry/entities/journal-entry.entity';
import { JournalEntryLine } from '../journal-entry/entities/journal-entry-line.entity';
import { JournalEntryService } from '../journal-entry/journal-entry.service';
import { JournalLineInput } from '../journal-entry/journal-entry.rules';
import { JournalEntryStatus, JournalSourceType } from '../journal-entry/enums/journal-entry.enum';

const round2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;
const TOLERANCE = 0.005;

/** One revenue / expense account's balance for the year, in one branch. */
interface BalanceRow {
  accountId: string;
  branchId: string | null;
  /** Σdebit − Σcredit for the year (revenue: negative when it earned). */
  net: number;
}

export interface ClosingPreview {
  fiscalYear: { id: string; name: string; code: string; startDate: string; endDate: string; isClosed: boolean };
  retainedEarnings: { id: string; code: string; name: string } | null;
  revenue: number;
  expense: number;
  netIncome: number;
  accounts: { accountId: string; code: string; name: string; type: 'revenue' | 'expense'; balance: number }[];
  branches: { branchId: string | null; branchName: string | null; netIncome: number }[];
  openPeriods: number;
  draftEntries: number;
  /** Blocking — the year can not be closed until fixed. */
  problems: string[];
  /** Informational. */
  warnings: string[];
  closingEntry: { id: string; entryNumber: string | null } | null;
}

/**
 * Year-end closing (C1). Closing a fiscal year posts ONE closing entry on its last
 * day: every revenue / expense account's balance for the year is zeroed (per branch)
 * against the retained-earnings account from the accounting settings. The next year
 * then starts with revenue and expenses at zero and last year's result in equity.
 *
 * The entry has source type FISCAL_YEAR_CLOSING, which the period reports (income
 * statement, P&L analysis, financial center, trial-balance movement) leave out, so
 * the closed year still shows its own result. Reopening the year reverses it.
 */
@Injectable()
export class FiscalYearClosingService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly journalService: JournalEntryService,
  ) {}

  async preview(id: string): Promise<ClosingPreview> {
    const m = this.dataSource.manager;
    const fy = await m.getRepository(FiscalYear).findOne({ where: { id } });
    if (!fy) throw new NotFoundException('السنة المالية غير موجودة');

    const rows = await this.balances(fy, m);
    const accounts = await this.accounts(rows.map((r) => r.accountId), m);
    const settings = await m.getRepository(AccountingSetting).findOne({ where: {} });
    const re = settings?.retainedEarningsAccountId
      ? await m.getRepository(ChartOfAccount).findOne({ where: { id: settings.retainedEarningsAccountId } })
      : null;

    const byAccount = new Map<string, number>();
    const byBranch = new Map<string | null, number>();
    for (const r of rows) {
      byAccount.set(r.accountId, round2((byAccount.get(r.accountId) ?? 0) + r.net));
      byBranch.set(r.branchId, round2((byBranch.get(r.branchId) ?? 0) - r.net));
    }
    let revenue = 0;
    let expense = 0;
    const accountRows: ClosingPreview['accounts'] = [];
    for (const [accountId, net] of byAccount) {
      if (Math.abs(net) < TOLERANCE) continue;
      const a = accounts.get(accountId);
      const type = a?.accountType === AccountType.REVENUE ? 'revenue' : 'expense';
      // Natural sign: revenue = credit balance, expense = debit balance.
      const balance = type === 'revenue' ? round2(-net) : round2(net);
      if (type === 'revenue') revenue = round2(revenue + balance);
      else expense = round2(expense + balance);
      accountRows.push({ accountId, code: a?.accountCode ?? '', name: a?.accountNameAr ?? '', type, balance });
    }
    accountRows.sort((x, y) => x.code.localeCompare(y.code));

    const branchIds = [...byBranch.keys()].filter((b): b is string => !!b);
    const branchNames = branchIds.length
      ? new Map((await m.getRepository(Branch).find({ where: { id: In(branchIds) }, withDeleted: true })).map((b): [string, string] => [b.id, b.name]))
      : new Map<string, string>();
    const branches = [...byBranch.entries()]
      .filter(([, v]) => Math.abs(v) >= TOLERANCE)
      .map(([branchId, netIncome]) => ({ branchId, branchName: branchId ? branchNames.get(branchId) ?? null : null, netIncome }));

    const openPeriods = await m.getRepository(AccountingPeriod).count({ where: { fiscalYearId: id, isClosed: false } });
    const draftEntries = await m
      .getRepository(JournalEntry)
      .createQueryBuilder('je')
      .where('je.status = :draft', { draft: JournalEntryStatus.DRAFT })
      .andWhere('je.entryDate >= :from AND je.entryDate <= :to', { from: fy.startDate, to: fy.endDate })
      .getCount();

    const problems: string[] = [];
    const warnings: string[] = [];
    if (!fy.isClosed) {
      if (openPeriods > 0) problems.push('لا يمكن إقفال السنة المالية قبل إقفال جميع الفترات المحاسبية');
      const reProblem = this.retainedEarningsProblem(settings, re);
      if (reProblem && accountRows.length) problems.push(reProblem);
      if (draftEntries > 0) warnings.push(`يوجد ${draftEntries} قيد مسودة بتاريخ داخل السنة — لن يمكن ترحيله بعد الإقفال`);
    }

    const closing = fy.closingJournalEntryId
      ? await m.getRepository(JournalEntry).findOne({ where: { id: fy.closingJournalEntryId }, select: { id: true, entryNumber: true } })
      : null;

    return {
      fiscalYear: { id: fy.id, name: fy.name, code: fy.code, startDate: fy.startDate, endDate: fy.endDate, isClosed: fy.isClosed },
      retainedEarnings: re ? { id: re.id, code: re.accountCode, name: re.accountNameAr } : null,
      revenue,
      expense,
      netIncome: round2(revenue - expense),
      accounts: accountRows,
      branches,
      openPeriods,
      draftEntries,
      problems,
      warnings,
      closingEntry: closing ? { id: closing.id, entryNumber: closing.entryNumber } : null,
    };
  }

  /**
   * Posts the closing entry for a fiscal year that is about to be closed, inside the
   * caller's transaction (the year must still be open). Returns its id, or null when
   * the year has no revenue / expense balance to close.
   */
  async postClosingEntry(fy: FiscalYear, manager: EntityManager, actorId?: string | null): Promise<string | null> {
    const rows = (await this.balances(fy, manager)).filter((r) => Math.abs(r.net) >= TOLERANCE);
    if (!rows.length) return null;

    const settings = await manager.getRepository(AccountingSetting).findOne({ where: {} });
    const re = settings?.retainedEarningsAccountId
      ? await manager.getRepository(ChartOfAccount).findOne({ where: { id: settings.retainedEarningsAccountId } })
      : null;
    const problem = this.retainedEarningsProblem(settings, re);
    if (problem) throw new BadRequestException(problem);

    const accounts = await this.accounts(rows.map((r) => r.accountId), manager);
    const lines: JournalLineInput[] = [];
    const resultByBranch = new Map<string | null, number>();
    for (const r of rows) {
      const name = accounts.get(r.accountId)?.accountNameAr ?? '';
      // Zero the balance: a debit balance is credited, a credit balance debited.
      lines.push({
        accountId: r.accountId,
        branchId: r.branchId,
        debit: r.net < 0 ? round2(-r.net) : 0,
        credit: r.net > 0 ? round2(r.net) : 0,
        description: `إقفال «${name}» — ${fy.name}`,
      });
      // Σ(debit − credit) of the closing lines = the branch's net income.
      resultByBranch.set(r.branchId, round2((resultByBranch.get(r.branchId) ?? 0) - r.net));
    }
    for (const [branchId, result] of resultByBranch) {
      if (Math.abs(result) < TOLERANCE) continue;
      lines.push({
        accountId: re!.id,
        branchId,
        debit: result < 0 ? round2(-result) : 0,
        credit: result > 0 ? round2(result) : 0,
        description: result > 0 ? `صافي ربح ${fy.name} إلى الأرباح المرحّلة` : `صافي خسارة ${fy.name} إلى الأرباح المرحّلة`,
      });
    }

    const period = await this.lastPeriod(fy, manager);
    const entry = await this.journalService.createSystemJournalEntry(
      {
        sourceType: JournalSourceType.FISCAL_YEAR_CLOSING,
        sourceId: fy.id,
        sourceNumber: fy.code,
        entryDate: fy.endDate,
        fiscalYearId: fy.id,
        accountingPeriodId: period.id,
        description: `قيد إقفال السنة المالية ${fy.name} — ترحيل الإيرادات والمصروفات إلى الأرباح المرحّلة`,
        lines,
        actorId: actorId ?? null,
        closing: true,
      },
      manager,
    );
    return entry.id;
  }

  /** Reverses the year's closing entry (the year was just reopened) inside the caller's transaction. */
  async reverseClosingEntry(fy: FiscalYear, manager: EntityManager, actorId?: string | null): Promise<void> {
    if (!fy.closingJournalEntryId) return;
    const original = await manager.getRepository(JournalEntry).findOne({
      where: { id: fy.closingJournalEntryId },
      relations: { lines: true },
      order: { lines: { lineNumber: 'ASC' } },
    });
    if (!original || original.status === JournalEntryStatus.REVERSED) return;
    const period = await this.lastPeriod(fy, manager);
    const reason = `إعادة فتح السنة المالية ${fy.name}`;
    const reversal = await this.journalService.createSystemJournalEntry(
      {
        sourceType: JournalSourceType.FISCAL_YEAR_CLOSING,
        sourceId: fy.id,
        sourceNumber: original.entryNumber,
        entryDate: fy.endDate,
        fiscalYearId: fy.id,
        accountingPeriodId: period.id,
        description: `عكس قيد إقفال السنة المالية ${fy.name} — ${reason}`,
        reversalOfJournalEntryId: original.id,
        lines: original.lines.map((l) => ({
          accountId: l.accountId,
          branchId: l.branchId,
          debit: Number(l.credit),
          credit: Number(l.debit),
          description: l.description ? `عكس: ${l.description}` : 'عكس قيد الإقفال',
        })),
        actorId: actorId ?? null,
        closing: true,
      },
      manager,
    );
    await this.journalService.markEntryReversed(original.id, reversal.id, reason, actorId, manager);
  }

  // =========================================================
  // HELPERS
  // =========================================================
  /** Revenue / expense balances of the year per account × branch (closing entries left out). */
  private async balances(fy: FiscalYear, manager: EntityManager): Promise<BalanceRow[]> {
    const raw = await manager
      .getRepository(JournalEntryLine)
      .createQueryBuilder('l')
      .innerJoin('l.journalEntry', 'je')
      .select('l.accountId', 'accountId')
      .addSelect('l.branchId', 'branchId')
      .addSelect('COALESCE(SUM(l.debit), 0) - COALESCE(SUM(l.credit), 0)', 'net')
      .where('je.isPosted = :posted', { posted: true })
      .andWhere('je.entryDate >= :from AND je.entryDate <= :to', { from: fy.startDate, to: fy.endDate })
      .andWhere('je.sourceType <> :closing', { closing: JournalSourceType.FISCAL_YEAR_CLOSING })
      .andWhere('l.accountId IN (SELECT a.id FROM chart_of_accounts a WHERE a.account_type IN (:...types))', {
        types: [AccountType.REVENUE, AccountType.EXPENSE],
      })
      .groupBy('l.accountId')
      .addGroupBy('l.branchId')
      .getRawMany<{ accountId: string; branchId: string | null; net: string }>();
    return raw.map((r) => ({ accountId: r.accountId, branchId: r.branchId ?? null, net: round2(Number(r.net)) }));
  }

  private async accounts(ids: string[], manager: EntityManager): Promise<Map<string, ChartOfAccount>> {
    const unique = [...new Set(ids)];
    if (!unique.length) return new Map();
    const rows = await manager.getRepository(ChartOfAccount).find({ where: { id: In(unique) }, withDeleted: true });
    return new Map(rows.map((a): [string, ChartOfAccount] => [a.id, a]));
  }

  private retainedEarningsProblem(settings: AccountingSetting | null, re: ChartOfAccount | null): string | null {
    if (!settings?.retainedEarningsAccountId) return 'حدد حساب الأرباح المرحّلة في إعدادات المحاسبة قبل إقفال السنة المالية';
    if (!re) return 'حساب الأرباح المرحّلة المحدد في إعدادات المحاسبة غير موجود';
    if (re.accountType !== AccountType.EQUITY) return 'حساب الأرباح المرحّلة يجب أن يكون من حسابات حقوق الملكية';
    if (!re.isActive || re.isHeader || !re.allowPosting) return `حساب الأرباح المرحّلة «${re.accountNameAr}» غير نشط أو لا يقبل الترحيل`;
    return null;
  }

  /** The period holding the year's last day (else its latest period). */
  private async lastPeriod(fy: FiscalYear, manager: EntityManager): Promise<AccountingPeriod> {
    const repo = manager.getRepository(AccountingPeriod);
    const period =
      (await repo
        .createQueryBuilder('p')
        .where('p.fiscalYearId = :id', { id: fy.id })
        .andWhere('p.startDate <= :d AND p.endDate >= :d', { d: fy.endDate })
        .getOne()) ?? (await repo.findOne({ where: { fiscalYearId: fy.id }, order: { endDate: 'DESC' } }));
    if (!period) throw new BadRequestException('لا توجد فترات محاسبية للسنة المالية');
    return period;
  }
}
