import { BadRequestException, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { applyBranchScope, BranchScope } from '../../common/utils/branch-scope.util';
import { JournalEntryLine } from '../journal-entry/entities/journal-entry-line.entity';
import { JournalSourceType } from '../journal-entry/enums/journal-entry.enum';
import { ChartOfAccount } from '../chart-of-account/entities/chart-of-account.entity';
import { AccountSubType, AccountType } from '../chart-of-account/enums/account.enum';
import { Branch } from '../branch/entities/branch.entity';
import { FiscalYear } from '../fiscal-year/entities/fiscal-year.entity';
import { ProfitLossReportService } from '../accounting-report/profit-loss-report.service';
import { ProfitLossQueryDto } from '../accounting-report/dto/profit-loss-query.dto';
import { FinancialCenterQueryDto, FcCompare } from './dto/financial-center-query.dto';
import {
  AccountNode,
  Bucket,
  CURRENT_ASSET_CLASSES,
  EPS,
  PerformanceTotals,
  PnlBucket,
  PnlClass,
  PositionClass,
  bucketEnd,
  bucketFor,
  bucketKey,
  bucketKeys,
  changePct,
  compareWindow,
  emptyPnl,
  pct,
  performanceTotals,
  pnlAmount,
  pnlClass,
  positionAmount,
  positionClass,
  round2,
  shiftIso,
} from './financial-center-math';

export interface FcWindow {
  from: string;
  to: string;
  bucket: Bucket;
  compare: { mode: FcCompare; from: string; to: string } | null;
}

interface AccountRow extends AccountNode {
  code: string;
  name: string;
  nameEn: string | null;
  isHeader: boolean;
  deleted: boolean;
}

interface MovementRow {
  accountId: string;
  bucket: string | null;
  branchId: string | null;
  debit: number;
  credit: number;
}

type ExpenseKind = 'operating_expense' | 'manufacturing_expense' | 'inventory_adjustment' | 'other_expense' | 'unclassified';
const EXPENSE_KINDS: ExpenseKind[] = ['operating_expense', 'manufacturing_expense', 'inventory_adjustment', 'other_expense', 'unclassified'];
const emptyKinds = (): Record<ExpenseKind, number> => ({ operating_expense: 0, manufacturing_expense: 0, inventory_adjustment: 0, other_expense: 0, unclassified: 0 });

function expenseKind(subType: AccountSubType | null): ExpenseKind | null {
  switch (subType) {
    case AccountSubType.COGS:
      return null;
    case AccountSubType.OPERATING_EXPENSE:
    case AccountSubType.MANUFACTURING_EXPENSE:
    case AccountSubType.INVENTORY_ADJUSTMENT:
    case AccountSubType.OTHER_EXPENSE:
      return subType;
    default:
      return 'unclassified';
  }
}

const POSITION_CLASSES: PositionClass[] = [
  'cashAndBank', 'receivables', 'inventory', 'otherCurrentAssets', 'fixedAssets', 'otherAssets',
  'payables', 'taxLiabilities', 'salaryLiabilities', 'otherLiabilities',
  'capital', 'retainedEarnings', 'otherEquity',
];
const ASSET_CLASSES: PositionClass[] = ['cashAndBank', 'receivables', 'inventory', 'otherCurrentAssets', 'fixedAssets', 'otherAssets'];
const LIABILITY_CLASSES: PositionClass[] = ['payables', 'taxLiabilities', 'salaryLiabilities', 'otherLiabilities'];
const EQUITY_CLASSES: PositionClass[] = ['capital', 'retainedEarnings', 'otherEquity'];

export interface PositionSnapshot {
  asOf: string;
  classes: Record<PositionClass, number>;
  /** Net income from the start of the fiscal year containing asOf. */
  currentPeriodProfit: number;
  /** Net income before that fiscal year that was never closed to retained earnings. */
  priorUnclosedProfit: number;
  currentAssets: number;
  totalAssets: number;
  currentLiabilities: number;
  totalLiabilities: number;
  totalEquity: number;
  liabilitiesAndEquity: number;
  difference: number;
  isBalanced: boolean;
  workingCapital: number;
  currentRatio: number | null;
  debtToEquity: number | null;
}

/**
 * Ledger-based sections of the Financial Intelligence Center: performance
 * (profitability), expenses and financial position. Every figure is read from
 * POSTED journal lines (`je.isPosted = true` — reversed entries and their
 * reversals both count and net to zero; drafts never count), restricted to the
 * caller's branch scope — the same basis as the income statement, balance
 * sheet and the profit & loss report, so the numbers reconcile with them.
 */
@Injectable()
export class FinancialCenterLedgerService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly profitLoss: ProfitLossReportService,
  ) {}

  // =========================================================
  // WINDOW
  // =========================================================
  window(q: FinancialCenterQueryDto): FcWindow {
    if (q.dateFrom > q.dateTo) throw new BadRequestException('تاريخ البداية بعد تاريخ النهاية');
    const mode: FcCompare = q.compare ?? 'previous';
    if (mode === 'custom' && q.compareFrom && q.compareTo && q.compareFrom > q.compareTo) {
      throw new BadRequestException('بداية فترة المقارنة بعد نهايتها');
    }
    const cmp = compareWindow(q.dateFrom, q.dateTo, mode, { from: q.compareFrom, to: q.compareTo });
    return { from: q.dateFrom, to: q.dateTo, bucket: bucketFor(q.dateFrom, q.dateTo), compare: cmp ? { mode, ...cmp } : null };
  }

  // =========================================================
  // PERFORMANCE (Overview + Profitability)
  // =========================================================
  async performance(q: FinancialCenterQueryDto, scope: BranchScope) {
    const w = this.window(q);
    const plQuery = Object.assign(new ProfitLossQueryDto(), { dateFrom: w.from, dateTo: w.to, branchId: q.branchId, compare: 'none' });
    const [accounts, rows, cmpRows, pl] = await Promise.all([
      this.accounts(),
      this.movements(w.from, w.to, q.branchId, scope, { bucket: w.bucket, byBranch: true, types: [AccountType.REVENUE, AccountType.EXPENSE] }),
      w.compare ? this.movements(w.compare.from, w.compare.to, q.branchId, scope, { types: [AccountType.REVENUE, AccountType.EXPENSE] }) : Promise.resolve([] as MovementRow[]),
      this.profitLoss.report(plQuery, scope),
    ]);

    const cls = (id: string): PnlClass | null => {
      const a = accounts.get(id);
      return a ? pnlClass(a.type, a.subType) : null;
    };

    const total = emptyPnl();
    const byBucket = new Map<string, PnlBucket>();
    const byBranch = new Map<string, PnlBucket>();
    const byAccount = new Map<string, number>();
    for (const r of rows) {
      const k = cls(r.accountId);
      if (!k) continue;
      const v = pnlAmount(k, r.debit, r.credit);
      total[k] += v;
      const b = byBucket.get(r.bucket!) ?? emptyPnl();
      b[k] += v;
      byBucket.set(r.bucket!, b);
      const br = byBranch.get(r.branchId ?? '') ?? emptyPnl();
      br[k] += v;
      byBranch.set(r.branchId ?? '', br);
      byAccount.set(r.accountId, (byAccount.get(r.accountId) ?? 0) + v);
    }
    const cmpTotal = emptyPnl();
    const cmpByAccount = new Map<string, number>();
    for (const r of cmpRows) {
      const k = cls(r.accountId);
      if (!k) continue;
      const v = pnlAmount(k, r.debit, r.credit);
      cmpTotal[k] += v;
      cmpByAccount.set(r.accountId, (cmpByAccount.get(r.accountId) ?? 0) + v);
    }

    const current = performanceTotals(total);
    const branchNames = await this.branchNames([...byBranch.keys()]);

    const lines = [...new Set([...byAccount.keys(), ...cmpByAccount.keys()])]
      .map((id) => {
        const a = accounts.get(id)!;
        const parent = a.parentId ? accounts.get(a.parentId) : undefined;
        const amount = round2(byAccount.get(id) ?? 0);
        const previous = w.compare ? round2(cmpByAccount.get(id) ?? 0) : null;
        return {
          accountId: id,
          code: a.code,
          name: a.name,
          nameEn: a.nameEn,
          cls: cls(id)!,
          subType: a.subType,
          groupId: parent?.id ?? null,
          groupName: parent?.name ?? null,
          groupNameEn: parent?.nameEn ?? null,
          amount,
          previous,
          changePct: changePct(amount, previous),
          pctOfRevenue: pct(amount, current.revenue),
        };
      })
      .filter((l) => Math.abs(l.amount) >= EPS || Math.abs(l.previous ?? 0) >= EPS)
      .sort((x, y) => x.code.localeCompare(y.code));

    return {
      period: { from: w.from, to: w.to, fiscalYearId: pl.period.fiscalYearId },
      compare: w.compare,
      bucket: w.bucket,
      current,
      previous: w.compare ? performanceTotals(cmpTotal) : null,
      trend: bucketKeys(w.from, w.to, w.bucket).map((key) => ({ bucket: key, ...performanceTotals(byBucket.get(key) ?? emptyPnl()) })),
      byBranch: [...byBranch.entries()]
        .map(([id, b]) => ({ branchId: id || null, branchName: id ? branchNames.get(id) ?? '—' : 'بدون فرع', ...performanceTotals(b) }))
        .sort((x, y) => y.revenue - x.revenue),
      lines,
      sales: {
        grossSales: pl.sales.grossSales,
        discounts: pl.sales.discounts,
        returns: pl.sales.returns,
        netSales: pl.sales.netSales,
        invoiceCount: pl.sales.invoiceCount,
        returnCount: pl.sales.returnCount,
        byCategory: pl.sales.byCategory,
        byProduct: pl.sales.byProduct.slice(0, 15),
      },
      /** Cross-check against the profit & loss report (same ledger basis): must always match. */
      reconciliation: {
        profitLossNetProfit: pl.summary.netProfit,
        netProfit: current.netProfit,
        matches: Math.abs(pl.summary.netProfit - current.netProfit) < EPS,
      },
    };
  }

  // =========================================================
  // EXPENSES
  // =========================================================
  async expenses(q: FinancialCenterQueryDto, scope: BranchScope) {
    const w = this.window(q);
    const [accounts, rows, cmpRows, fyId] = await Promise.all([
      this.accounts(),
      this.movements(w.from, w.to, q.branchId, scope, { bucket: w.bucket, byBranch: true, types: [AccountType.REVENUE, AccountType.EXPENSE] }),
      w.compare ? this.movements(w.compare.from, w.compare.to, q.branchId, scope, { types: [AccountType.REVENUE, AccountType.EXPENSE] }) : Promise.resolve([] as MovementRow[]),
      this.fiscalYearIdFor(w.from),
    ]);

    let revenue = 0;
    let prevRevenue = 0;
    let cogs = 0;
    let prevCogs = 0;
    const kinds = emptyKinds();
    const prevKinds = emptyKinds();
    const byAccount = new Map<string, number>();
    const prevByAccount = new Map<string, number>();
    const byBucket = new Map<string, Record<ExpenseKind, number>>();
    const byBranch = new Map<string, Record<ExpenseKind, number>>();

    const visit = (r: MovementRow, isCompare: boolean) => {
      const a = accounts.get(r.accountId);
      if (!a) return;
      if (a.type === AccountType.REVENUE) {
        if (a.subType === AccountSubType.OTHER_REVENUE) return;
        if (isCompare) prevRevenue += r.credit - r.debit;
        else revenue += r.credit - r.debit;
        return;
      }
      const v = r.debit - r.credit;
      const kind = expenseKind(a.subType);
      if (!kind) {
        if (isCompare) prevCogs += v;
        else cogs += v;
        return;
      }
      if (isCompare) {
        prevKinds[kind] += v;
        prevByAccount.set(r.accountId, (prevByAccount.get(r.accountId) ?? 0) + v);
        return;
      }
      kinds[kind] += v;
      byAccount.set(r.accountId, (byAccount.get(r.accountId) ?? 0) + v);
      const b = byBucket.get(r.bucket!) ?? emptyKinds();
      b[kind] += v;
      byBucket.set(r.bucket!, b);
      const br = byBranch.get(r.branchId ?? '') ?? emptyKinds();
      br[kind] += v;
      byBranch.set(r.branchId ?? '', br);
    };
    rows.forEach((r) => visit(r, false));
    cmpRows.forEach((r) => visit(r, true));

    const sumKinds = (k: Record<ExpenseKind, number>) => round2(EXPENSE_KINDS.reduce((s, x) => s + k[x], 0));
    const total = sumKinds(kinds);
    const previousTotal = w.compare ? sumKinds(prevKinds) : null;
    const kindRow = (k: Record<ExpenseKind, number>) => ({
      operating_expense: round2(k.operating_expense),
      manufacturing_expense: round2(k.manufacturing_expense),
      inventory_adjustment: round2(k.inventory_adjustment),
      other_expense: round2(k.other_expense),
      unclassified: round2(k.unclassified),
      total: sumKinds(k),
    });

    const byAccountRows = [...new Set([...byAccount.keys(), ...prevByAccount.keys()])]
      .map((id) => {
        const a = accounts.get(id)!;
        const parent = a.parentId ? accounts.get(a.parentId) : undefined;
        const amount = round2(byAccount.get(id) ?? 0);
        const previous = w.compare ? round2(prevByAccount.get(id) ?? 0) : null;
        return {
          accountId: id,
          code: a.code,
          name: a.name,
          nameEn: a.nameEn,
          kind: expenseKind(a.subType)!,
          groupId: parent?.id ?? null,
          groupName: parent?.name ?? 'بدون مجموعة',
          groupNameEn: parent?.nameEn ?? null,
          amount,
          previous,
          diff: previous == null ? null : round2(amount - previous),
          changePct: changePct(amount, previous),
          pctOfRevenue: pct(amount, revenue),
          pctOfExpenses: pct(amount, total),
        };
      })
      .filter((l) => Math.abs(l.amount) >= EPS || Math.abs(l.previous ?? 0) >= EPS)
      .sort((x, y) => y.amount - x.amount);

    const groups = new Map<string, { groupId: string | null; groupName: string; groupNameEn: string | null; amount: number; previous: number; accounts: number }>();
    for (const l of byAccountRows) {
      const key = l.groupId ?? '';
      const g = groups.get(key) ?? { groupId: l.groupId, groupName: l.groupName, groupNameEn: l.groupNameEn, amount: 0, previous: 0, accounts: 0 };
      g.amount += l.amount;
      g.previous += l.previous ?? 0;
      g.accounts += 1;
      groups.set(key, g);
    }
    const branchNames = await this.branchNames([...byBranch.keys()]);

    return {
      period: { from: w.from, to: w.to, fiscalYearId: fyId },
      compare: w.compare,
      bucket: w.bucket,
      totals: {
        previousTotal,
        changePct: changePct(total, previousTotal),
        ...kindRow(kinds),
        previousByKind: w.compare ? kindRow(prevKinds) : null,
        cogs: round2(cogs),
        previousCogs: w.compare ? round2(prevCogs) : null,
        revenue: round2(revenue),
        previousRevenue: w.compare ? round2(prevRevenue) : null,
        pctOfRevenue: pct(total, revenue),
        previousPctOfRevenue: w.compare ? pct(previousTotal ?? 0, prevRevenue) : null,
      },
      byGroup: [...groups.values()]
        .map((g) => ({
          ...g,
          amount: round2(g.amount),
          previous: w.compare ? round2(g.previous) : null,
          changePct: w.compare ? changePct(g.amount, g.previous) : null,
          pctOfRevenue: pct(g.amount, revenue),
          pctOfExpenses: pct(g.amount, total),
        }))
        .sort((x, y) => y.amount - x.amount),
      byAccount: byAccountRows,
      trend: bucketKeys(w.from, w.to, w.bucket).map((key) => ({ bucket: key, ...kindRow(byBucket.get(key) ?? emptyKinds()) })),
      byBranch: [...byBranch.entries()]
        .map(([id, k]) => ({ branchId: id || null, branchName: id ? branchNames.get(id) ?? '—' : 'بدون فرع', ...kindRow(k) }))
        .sort((x, y) => y.total - x.total),
    };
  }

  // =========================================================
  // FINANCIAL POSITION
  // =========================================================
  async position(q: FinancialCenterQueryDto, scope: BranchScope) {
    const w = this.window(q);
    const accounts = await this.accounts();
    const children = new Map<string, AccountNode[]>();
    for (const a of accounts.values()) {
      if (!a.parentId) continue;
      children.set(a.parentId, [...(children.get(a.parentId) ?? []), a]);
    }
    const classOf = new Map<string, { cls: PositionClass; inferred: boolean }>();
    for (const a of accounts.values()) {
      const c = positionClass(a, children);
      if (c) classOf.set(a.id, c);
    }

    const cmpAsOf = w.compare?.to ?? null;
    const [fy, cmpFy] = await Promise.all([this.fiscalYearFor(w.to), cmpAsOf ? this.fiscalYearFor(cmpAsOf) : Promise.resolve(null)]);
    const [balances, cmpBalances, openingBase, trendRows] = await Promise.all([
      this.balances(w.to, q.branchId, scope, fy?.startDate ?? null),
      cmpAsOf ? this.balances(cmpAsOf, q.branchId, scope, cmpFy?.startDate ?? null) : Promise.resolve(null),
      this.balances(shiftIso(w.from, -1), q.branchId, scope, null),
      this.movements(w.from, w.to, q.branchId, scope, { bucket: w.bucket }),
    ]);

    const current = this.snapshot(w.to, balances, accounts, classOf);
    const previous = cmpAsOf && cmpBalances ? this.snapshot(cmpAsOf, cmpBalances, accounts, classOf) : null;

    // Trend: roll the opening balances forward bucket by bucket.
    const running = new Map<string, { debit: number; credit: number }>();
    const add = (accountId: string, debit: number, credit: number) => {
      const e = running.get(accountId) ?? { debit: 0, credit: 0 };
      e.debit += debit;
      e.credit += credit;
      running.set(accountId, e);
    };
    for (const r of openingBase) add(r.accountId, r.debit, r.credit);
    const movesByBucket = new Map<string, MovementRow[]>();
    for (const r of trendRows) movesByBucket.set(r.bucket!, [...(movesByBucket.get(r.bucket!) ?? []), r]);
    const trend = bucketKeys(w.from, w.to, w.bucket).map((key) => {
      for (const r of movesByBucket.get(key) ?? []) add(r.accountId, r.debit, r.credit);
      const date = bucketEnd(key, w.bucket, w.to);
      const s = this.snapshot(date, [...running.entries()].map(([accountId, v]) => ({ accountId, debit: v.debit, credit: v.credit, prior: false })), accounts, classOf);
      return {
        bucket: key,
        date,
        totalAssets: s.totalAssets,
        totalLiabilities: s.totalLiabilities,
        totalEquity: s.totalEquity,
        workingCapital: s.workingCapital,
        currentRatio: s.currentRatio,
      };
    });

    // Lines (assets / liabilities / equity accounts with a balance)
    const net = (rows: { accountId: string; debit: number; credit: number }[]) => {
      const m = new Map<string, number>();
      for (const r of rows) {
        const a = accounts.get(r.accountId);
        if (!a || !classOf.has(r.accountId)) continue;
        m.set(r.accountId, (m.get(r.accountId) ?? 0) + positionAmount(a.type, r.debit, r.credit));
      }
      return m;
    };
    const curNet = net(balances);
    const prevNet = cmpBalances ? net(cmpBalances) : new Map<string, number>();
    const lines = [...new Set([...curNet.keys(), ...prevNet.keys()])]
      .map((id) => {
        const a = accounts.get(id)!;
        const c = classOf.get(id)!;
        return {
          accountId: id,
          code: a.code,
          name: a.name,
          nameEn: a.nameEn,
          type: a.type,
          cls: c.cls,
          inferred: c.inferred,
          amount: round2(curNet.get(id) ?? 0),
          previous: cmpBalances ? round2(prevNet.get(id) ?? 0) : null,
        };
      })
      .filter((l) => Math.abs(l.amount) >= EPS || Math.abs(l.previous ?? 0) >= EPS)
      .sort((x, y) => x.code.localeCompare(y.code));

    return {
      asOf: w.to,
      compareAsOf: cmpAsOf,
      compare: w.compare,
      bucket: w.bucket,
      fiscalYear: fy ? { id: fy.id, name: fy.name, startDate: fy.startDate, endDate: fy.endDate } : null,
      current,
      previous,
      lines,
      trend,
    };
  }

  private snapshot(
    asOf: string,
    rows: { accountId: string; debit: number; credit: number; prior: boolean }[],
    accounts: Map<string, AccountRow>,
    classOf: Map<string, { cls: PositionClass; inferred: boolean }>,
  ): PositionSnapshot {
    const classes = Object.fromEntries(POSITION_CLASSES.map((c) => [c, 0])) as Record<PositionClass, number>;
    let currentProfit = 0;
    let priorProfit = 0;
    for (const r of rows) {
      const a = accounts.get(r.accountId);
      if (!a) continue;
      const c = classOf.get(r.accountId);
      if (c) {
        classes[c.cls] += positionAmount(a.type, r.debit, r.credit);
        continue;
      }
      // Revenue/expense accounts are never closed → their cumulative net is equity.
      const p = a.type === AccountType.REVENUE ? r.credit - r.debit : a.type === AccountType.EXPENSE ? -(r.debit - r.credit) : 0;
      if (r.prior) priorProfit += p;
      else currentProfit += p;
    }
    for (const c of POSITION_CLASSES) classes[c] = round2(classes[c]);
    const sum = (list: PositionClass[]) => round2(list.reduce((s, c) => s + classes[c], 0));
    const currentAssets = sum(CURRENT_ASSET_CLASSES);
    const totalAssets = sum(ASSET_CLASSES);
    const totalLiabilities = sum(LIABILITY_CLASSES);
    const currentLiabilities = totalLiabilities;
    const currentPeriodProfit = round2(currentProfit);
    const priorUnclosedProfit = round2(priorProfit);
    const totalEquity = round2(sum(EQUITY_CLASSES) + currentPeriodProfit + priorUnclosedProfit);
    const liabilitiesAndEquity = round2(totalLiabilities + totalEquity);
    const difference = round2(totalAssets - liabilitiesAndEquity);
    return {
      asOf,
      classes,
      currentPeriodProfit,
      priorUnclosedProfit,
      currentAssets,
      totalAssets,
      currentLiabilities,
      totalLiabilities,
      totalEquity,
      liabilitiesAndEquity,
      difference,
      isBalanced: Math.abs(difference) < EPS,
      workingCapital: round2(currentAssets - currentLiabilities),
      currentRatio: currentLiabilities > EPS ? round2(currentAssets / currentLiabilities) : null,
      debtToEquity: totalEquity > EPS ? round2(totalLiabilities / totalEquity) : null,
    };
  }

  // =========================================================
  // DATA ACCESS
  // =========================================================
  /** The whole chart of accounts (incl. soft-deleted — a deleted account with posted lines must still count). */
  private async accounts(): Promise<Map<string, AccountRow>> {
    const rows = await this.dataSource.getRepository(ChartOfAccount).find({ withDeleted: true });
    return new Map(
      rows.map((a) => [
        a.id,
        {
          id: a.id,
          parentId: a.parentId,
          type: a.accountType,
          subType: a.accountSubType,
          code: a.accountCode,
          name: a.deletedAt ? `${a.accountNameAr} (محذوف)` : a.accountNameAr,
          nameEn: a.accountNameEn,
          isHeader: a.isHeader,
          deleted: !!a.deletedAt,
        },
      ]),
    );
  }

  /** Σdebit/Σcredit of POSTED lines in [from, to], optionally by bucket and branch. */
  private async movements(
    from: string,
    to: string,
    branchId: string | undefined,
    scope: BranchScope,
    opts: { bucket?: Bucket; byBranch?: boolean; types?: AccountType[] } = {},
  ): Promise<MovementRow[]> {
    const qb = this.dataSource
      .getRepository(JournalEntryLine)
      .createQueryBuilder('l')
      .innerJoin('l.journalEntry', 'je')
      .select('l.accountId', 'accountId')
      .addSelect('COALESCE(SUM(l.debit), 0)', 'd')
      .addSelect('COALESCE(SUM(l.credit), 0)', 'c')
      .where('je.isPosted = :posted', { posted: true })
      .andWhere('je.entryDate >= :from AND je.entryDate <= :to', { from, to })
      // Period movement: the year-end closing entry is not part of any period's result.
      .andWhere('je.sourceType <> :closing', { closing: JournalSourceType.FISCAL_YEAR_CLOSING })
      .groupBy('l.accountId');
    if (opts.bucket) {
      qb.addSelect(opts.bucket === 'month' ? `DATE_FORMAT(je.entryDate, '%Y-%m')` : `DATE_FORMAT(je.entryDate, '%Y-%m-%d')`, 'bucket').addGroupBy('bucket');
    }
    if (opts.byBranch) qb.addSelect('l.branchId', 'branchId').addGroupBy('l.branchId');
    if (opts.types?.length) {
      qb.andWhere('l.accountId IN (SELECT a.id FROM chart_of_accounts a WHERE a.account_type IN (:...types))', { types: opts.types });
    }
    if (branchId) qb.andWhere('l.branchId = :branchId', { branchId });
    applyBranchScope(qb, 'l.branchId', scope);
    const raw = await qb.getRawMany<{ accountId: string; bucket?: string; branchId?: string | null; d: string; c: string }>();
    return raw.map((r) => ({ accountId: r.accountId, bucket: r.bucket ?? null, branchId: r.branchId ?? null, debit: Number(r.d), credit: Number(r.c) }));
  }

  /** Cumulative Σdebit/Σcredit by account up to `asOf`; `prior` flags lines dated before `splitDate`. */
  private async balances(asOf: string, branchId: string | undefined, scope: BranchScope, splitDate: string | null) {
    const qb = this.dataSource
      .getRepository(JournalEntryLine)
      .createQueryBuilder('l')
      .innerJoin('l.journalEntry', 'je')
      .select('l.accountId', 'accountId')
      .addSelect(splitDate ? 'CASE WHEN je.entryDate < :split THEN 1 ELSE 0 END' : '0', 'prior')
      .addSelect('COALESCE(SUM(l.debit), 0)', 'd')
      .addSelect('COALESCE(SUM(l.credit), 0)', 'c')
      .where('je.isPosted = :posted', { posted: true })
      .andWhere('je.entryDate <= :asOf', { asOf })
      .groupBy('l.accountId')
      .addGroupBy('prior');
    if (splitDate) qb.setParameter('split', splitDate);
    if (branchId) qb.andWhere('l.branchId = :branchId', { branchId });
    applyBranchScope(qb, 'l.branchId', scope);
    const raw = await qb.getRawMany<{ accountId: string; prior: string | number; d: string; c: string }>();
    return raw.map((r) => ({ accountId: r.accountId, prior: Number(r.prior) === 1, debit: Number(r.d), credit: Number(r.c) }));
  }

  private async branchNames(ids: string[]): Promise<Map<string, string>> {
    const real = ids.filter(Boolean);
    if (!real.length) return new Map();
    const rows = await this.dataSource.getRepository(Branch).find({ where: real.map((id) => ({ id })), withDeleted: true });
    return new Map(rows.map((b) => [b.id, b.name]));
  }

  private fiscalYearFor(date: string): Promise<FiscalYear | null> {
    return this.dataSource.getRepository(FiscalYear).createQueryBuilder('fy').where('fy.startDate <= :d AND fy.endDate >= :d', { d: date }).getOne();
  }

  private async fiscalYearIdFor(date: string): Promise<string | null> {
    return (await this.fiscalYearFor(date))?.id ?? null;
  }
}

export type { PerformanceTotals };
