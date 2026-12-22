import { Injectable, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { JournalSourceType } from '../journal-entry/enums/journal-entry.enum';
import { BranchScope } from '../../common/utils/branch-scope.util';
import {
  ACCOUNT_SUBTYPE_LABELS,
  AccountSubType,
} from '../chart-of-account/enums/account.enum';
import {
  Bucket,
  bucketFor,
  bucketKeys,
  compareWindow,
  CompareMode,
} from '../financial-center/financial-center-math';
import {
  addTotals,
  CenterNode,
  changePct,
  completeness,
  emptyTotals,
  isUnusualIncrease,
  pct,
  round2,
  rollUp,
  showsProfit,
  splitMovement,
  subtree,
  Totals,
} from './cost-center-dashboard.math';
import {
  CostCenterDashboardQueryDto,
  CostCenterDetailQueryDto,
  CostCenterLinesQueryDto,
} from './dto/cost-center-dashboard.dto';

/** Path value for the lines that carry no center. */
export const UNALLOCATED = 'unallocated';

interface DashCenter extends CenterNode {
  code: string;
  name: string;
  nameEn: string | null;
  level: number;
  isActive: boolean;
  notes: string | null;
}

interface Window {
  from: string;
  to: string;
}

/** WHERE for posted P&L lines — the same basis as the income statement. */
interface Filter {
  where: string;
  params: unknown[];
}

const n = (v: unknown) => Number(v ?? 0);
const bucketSql = (b: Bucket) =>
  b === 'month'
    ? "DATE_FORMAT(je.entry_date, '%Y-%m')"
    : "DATE_FORMAT(je.entry_date, '%Y-%m-%d')";

/**
 * Cost-center dashboard. Actuals come from POSTED journal lines on revenue /
 * expense accounts, the year-end closing excluded — the income statement's
 * basis, so Σ centers + unallocated = net profit for the same window. A
 * reversed entry and its reversal are both posted and cancel out. Opening
 * balances touch balance-sheet accounts only, so they never appear here.
 * Every sum is done in SQL on DECIMAL columns; the service only combines a
 * few hundred grouped rows, never raw journal lines.
 */
@Injectable()
export class CostCenterDashboardService {
  constructor(private readonly dataSource: DataSource) {}

  // ---------------------------------------------------------------- shared
  private async centers(): Promise<DashCenter[]> {
    const rows = await this.dataSource.query<Record<string, unknown>[]>(
      `SELECT id, code, name, name_en AS nameEn, type, parent_id AS parentId, level,
              is_header AS isHeader, is_active AS isActive, notes
         FROM cost_centers WHERE deleted_at IS NULL ORDER BY code`,
    );
    return rows.map((r) => ({
      id: String(r.id),
      code: String(r.code),
      name: String(r.name),
      nameEn: (r.nameEn as string | null) ?? null,
      type: String(r.type),
      parentId: (r.parentId as string | null) ?? null,
      level: n(r.level),
      isHeader: n(r.isHeader) === 1,
      isActive: n(r.isActive) === 1,
      notes: (r.notes as string | null) ?? null,
    }));
  }

  /**
   * Base filter. `centerIds`: null = every line (with or without a center),
   * [] = no line, otherwise only lines on those centers. `unallocatedOnly`
   * picks the lines with no center.
   */
  private filter(
    win: Window,
    q: { branchId?: string; beforeAllocation?: boolean },
    scope: BranchScope,
    centerIds: string[] | null,
    unallocatedOnly = false,
  ): Filter {
    const parts = [
      'je.is_posted = 1',
      'je.entry_date >= ?',
      'je.entry_date <= ?',
      'je.source_type <> ?',
      "a.account_type IN ('revenue','expense')",
    ];
    const params: unknown[] = [
      win.from,
      win.to,
      JournalSourceType.FISCAL_YEAR_CLOSING,
    ];
    if (q.beforeAllocation) {
      parts.push('je.source_type <> ?');
      params.push(JournalSourceType.COST_ALLOCATION);
    }
    if (q.branchId) {
      parts.push('l.branch_id = ?');
      params.push(q.branchId);
    }
    if (scope !== null) {
      if (!scope.length) parts.push('1 = 0');
      else {
        parts.push(`l.branch_id IN (${scope.map(() => '?').join(',')})`);
        params.push(...scope);
      }
    }
    if (unallocatedOnly) parts.push('l.cost_center_id IS NULL');
    else if (centerIds) {
      if (!centerIds.length) parts.push('1 = 0');
      else {
        parts.push(
          `l.cost_center_id IN (${centerIds.map(() => '?').join(',')})`,
        );
        params.push(...centerIds);
      }
    }
    return { where: parts.join(' AND '), params };
  }

  private windows(q: {
    dateFrom: string;
    dateTo: string;
    compare?: string;
    compareFrom?: string;
    compareTo?: string;
  }) {
    const current: Window = { from: q.dateFrom, to: q.dateTo };
    const bucket = bucketFor(q.dateFrom, q.dateTo);
    const compare = compareWindow(
      q.dateFrom,
      q.dateTo,
      (q.compare ?? 'previous') as CompareMode,
      { from: q.compareFrom, to: q.compareTo },
    );
    return {
      current,
      compare,
      bucket,
      keys: bucketKeys(current.from, current.to, bucket),
    };
  }

  private async fiscalYearFor(win: Window): Promise<string | null> {
    const [fy] = await this.dataSource.query<{ id: string }[]>(
      'SELECT id FROM fiscal_years WHERE start_date <= ? AND end_date >= ? AND deleted_at IS NULL LIMIT 1',
      [win.from, win.to],
    );
    return fy?.id ?? null;
  }

  // ---------------------------------------------------------------- dashboard
  async dashboard(q: CostCenterDashboardQueryDto, scope: BranchScope) {
    const all = await this.centers();
    const { current, compare, bucket, keys } = this.windows(q);

    // Which centers the filter covers (D4: a header means its whole subtree).
    let inScope: DashCenter[] = all;
    if (q.costCenterId) {
      if (!all.some((c) => c.id === q.costCenterId))
        throw new NotFoundException('مركز التكلفة غير موجود');
      const ids = new Set(subtree(all, q.costCenterId));
      inScope = inScope.filter((c) => ids.has(c.id));
    }
    const type: string | undefined = q.type;
    if (type) inScope = inScope.filter((c) => c.type === type);
    const scoped = !!(q.costCenterId || q.type);
    const scopeIds = scoped ? inScope.map((c) => c.id) : null;
    const cur = this.filter(current, q, scope, scopeIds);

    type Grouped = {
      centerId: string | null;
      type: string;
      subType: string | null;
      branchId: string | null;
      bucket: string;
      d: string;
      c: string;
      abs: string;
      n_lines: string;
    };
    const [grouped, byAccountRaw, compareRaw] = await Promise.all([
      this.dataSource.query<Grouped[]>(
        `SELECT l.cost_center_id AS centerId, a.account_type AS type, a.account_sub_type AS subType,
                l.branch_id AS branchId, ${bucketSql(bucket)} AS bucket,
                COALESCE(SUM(l.debit), 0) AS d, COALESCE(SUM(l.credit), 0) AS c,
                COALESCE(SUM(ABS(l.debit - l.credit)), 0) AS abs, COUNT(*) AS n_lines
           FROM journal_entry_lines l
           JOIN journal_entries je ON je.id = l.journal_entry_id
           JOIN chart_of_accounts a ON a.id = l.account_id
          WHERE ${cur.where}
          GROUP BY l.cost_center_id, a.account_type, a.account_sub_type, l.branch_id, ${bucketSql(bucket)}`,
        cur.params,
      ),
      this.dataSource.query<
        {
          accountId: string;
          code: string;
          name: string;
          type: string;
          subType: string | null;
          d: string;
          c: string;
        }[]
      >(
        `SELECT l.account_id AS accountId, a.account_code AS code, a.account_name_ar AS name,
                a.account_type AS type, a.account_sub_type AS subType,
                COALESCE(SUM(l.debit), 0) AS d, COALESCE(SUM(l.credit), 0) AS c
           FROM journal_entry_lines l
           JOIN journal_entries je ON je.id = l.journal_entry_id
           JOIN chart_of_accounts a ON a.id = l.account_id
          WHERE ${cur.where} AND l.cost_center_id IS NOT NULL
          GROUP BY l.account_id, a.account_code, a.account_name_ar, a.account_type, a.account_sub_type`,
        cur.params,
      ),
      compare
        ? (() => {
            const f = this.filter(compare, q, scope, scopeIds);
            return this.dataSource.query<
              { centerId: string | null; type: string; d: string; c: string }[]
            >(
              `SELECT l.cost_center_id AS centerId, a.account_type AS type,
                      COALESCE(SUM(l.debit), 0) AS d, COALESCE(SUM(l.credit), 0) AS c
                 FROM journal_entry_lines l
                 JOIN journal_entries je ON je.id = l.journal_entry_id
                 JOIN chart_of_accounts a ON a.id = l.account_id
                WHERE ${f.where}
                GROUP BY l.cost_center_id, a.account_type`,
              f.params,
            );
          })()
        : Promise.resolve(null),
    ]);

    // ---- per-center own totals (lines sit on leaves), unallocated bucket
    const own = new Map<string, Totals>();
    const ownLines = new Map<string, number>();
    const unallocated = emptyTotals();
    const allocatedAbs = { revenue: 0, expenses: 0 };
    const unallocatedAbs = { revenue: 0, expenses: 0 };
    const keyIndex = new Map(keys.map((k, i) => [k, i]));
    const trendTotal = keys.map(() => emptyTotals());
    const trendByCenter = new Map<string, Totals[]>();
    const byTypeSub = new Map<string, number>(); // expense by sub-type
    const byBranch = new Map<string, Totals>();
    let cogs = 0;

    for (const g of grouped) {
      const t = splitMovement(g.type, n(g.d), n(g.c));
      const absKey: keyof Totals =
        g.type === 'revenue' ? 'revenue' : 'expenses';
      if (g.centerId == null) {
        addTotals(unallocated, t);
        unallocatedAbs[absKey] += n(g.abs);
        continue;
      }
      allocatedAbs[absKey] += n(g.abs);
      addTotals(
        own.get(g.centerId) ??
          own.set(g.centerId, emptyTotals()).get(g.centerId)!,
        t,
      );
      ownLines.set(g.centerId, (ownLines.get(g.centerId) ?? 0) + n(g.n_lines));
      const i = keyIndex.get(g.bucket);
      if (i != null) {
        addTotals(trendTotal[i], t);
        const series =
          trendByCenter.get(g.centerId) ??
          trendByCenter
            .set(
              g.centerId,
              keys.map(() => emptyTotals()),
            )
            .get(g.centerId)!;
        addTotals(series[i], t);
      }
      if (g.type === 'expense') {
        const sub = g.subType ?? '';
        byTypeSub.set(sub, round2((byTypeSub.get(sub) ?? 0) + t.expenses));
        if (g.subType === AccountSubType.COGS) cogs = round2(cogs + t.expenses);
      }
      const bKey = g.branchId ?? '';
      addTotals(
        byBranch.get(bKey) ?? byBranch.set(bKey, emptyTotals()).get(bKey)!,
        t,
      );
    }

    const cmpOwn = new Map<string, Totals>();
    const cmpUnallocated = emptyTotals();
    for (const r of compareRaw ?? []) {
      const t = splitMovement(r.type, n(r.d), n(r.c));
      if (r.centerId == null) addTotals(cmpUnallocated, t);
      else
        addTotals(
          cmpOwn.get(r.centerId) ??
            cmpOwn.set(r.centerId, emptyTotals()).get(r.centerId)!,
          t,
        );
    }

    // ---- rows: every in-scope center; headers = Σ subtree (D4)
    const rolled = rollUp(all, own);
    const cmpRolled = compare ? rollUp(all, cmpOwn) : null;
    const allocated = emptyTotals();
    for (const t of own.values()) addTotals(allocated, t);
    const linesOf = (id: string) =>
      subtree(all, id).reduce((s, x) => s + (ownLines.get(x) ?? 0), 0);

    const rows = inScope.map((c) => {
      const t = rolled.get(c.id) ?? emptyTotals();
      const before = cmpRolled?.get(c.id) ?? null;
      const lines = linesOf(c.id);
      return {
        id: c.id,
        code: c.code,
        name: c.name,
        nameEn: c.nameEn,
        type: c.type,
        parentId: c.parentId,
        level: c.level,
        isHeader: c.isHeader,
        isActive: c.isActive,
        revenue: t.revenue,
        expenses: t.expenses,
        net: round2(t.revenue - t.expenses),
        showsProfit: showsProfit(c.type, t.revenue),
        lines,
        expenseShare: pct(t.expenses, allocated.expenses),
        compare: before
          ? {
              revenue: before.revenue,
              expenses: before.expenses,
              net: round2(before.revenue - before.expenses),
            }
          : null,
        expenseChangePct: before
          ? changePct(t.expenses, before.expenses)
          : null,
        unusualIncrease: isUnusualIncrease(
          t.expenses,
          before ? before.expenses : null,
        ),
      };
    });

    const activeLeaves = inScope.filter((c) => !c.isHeader && c.isActive);
    const cmpAllocated = emptyTotals();
    for (const t of cmpOwn.values()) addTotals(cmpAllocated, t);

    const branchNames = await this.branchNames(
      [...byBranch.keys()].filter(Boolean),
    );

    return {
      period: { from: current.from, to: current.to, bucket },
      compare: compare ?? null,
      fiscalYearId: await this.fiscalYearFor(current),
      scoped,
      // Every center (unfiltered) — for the center picker.
      centers: all.map((c) => ({
        id: c.id,
        code: c.code,
        name: c.name,
        nameEn: c.nameEn,
        type: c.type,
        parentId: c.parentId,
        level: c.level,
        isHeader: c.isHeader,
        isActive: c.isActive,
      })),
      kpis: {
        revenue: allocated.revenue,
        expenses: allocated.expenses,
        cogs,
        operatingExpenses: round2(allocated.expenses - cogs),
        net: round2(allocated.revenue - allocated.expenses),
        // With a center / type filter the unallocated bucket is out of scope.
        unallocated: scoped
          ? null
          : {
              ...unallocated,
              net: round2(unallocated.revenue - unallocated.expenses),
            },
        completeness: scoped
          ? null
          : {
              revenue: completeness(
                allocatedAbs.revenue,
                unallocatedAbs.revenue,
              ),
              expenses: completeness(
                allocatedAbs.expenses,
                unallocatedAbs.expenses,
              ),
            },
        activeCenters: activeLeaves.length,
        idleCenters: activeLeaves.filter((c) => !(ownLines.get(c.id) ?? 0))
          .length,
        unusualCenters: rows.filter((r) => !r.isHeader && r.unusualIncrease)
          .length,
        // D1 — no budget module yet: never a number.
        budget: null,
        compare: compare
          ? {
              revenue: cmpAllocated.revenue,
              expenses: cmpAllocated.expenses,
              net: round2(cmpAllocated.revenue - cmpAllocated.expenses),
              unallocatedNet: scoped
                ? null
                : round2(cmpUnallocated.revenue - cmpUnallocated.expenses),
            }
          : null,
      },
      rows,
      byType: ['production', 'sales', 'service', 'admin'].map((type) => {
        const t = emptyTotals();
        for (const c of all)
          if (!c.isHeader && c.type === type && own.has(c.id))
            addTotals(t, own.get(c.id)!);
        return { type, ...t };
      }),
      bySubType: [...byTypeSub.entries()]
        .map(([subType, amount]) => ({
          subType: subType || null,
          label: subType
            ? (ACCOUNT_SUBTYPE_LABELS[subType as AccountSubType] ?? subType)
            : 'غير مصنّف',
          amount,
        }))
        .sort((a, b) => b.amount - a.amount),
      byBranch: [...byBranch.entries()]
        .map(([id, t]) => ({
          branchId: id || null,
          branchName: id ? (branchNames.get(id) ?? null) : null,
          ...t,
        }))
        .sort((a, b) => b.expenses - a.expenses),
      byAccount: byAccountRaw
        .map((r) => {
          const t = splitMovement(r.type, n(r.d), n(r.c));
          return {
            accountId: r.accountId,
            accountCode: r.code,
            accountName: r.name,
            section: r.type === 'revenue' ? 'revenue' : 'expense',
            subType: r.subType,
            amount: round2(r.type === 'revenue' ? t.revenue : t.expenses),
          };
        })
        .filter((r) => Math.abs(r.amount) >= 0.005)
        .sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount))
        .slice(0, 100),
      trend: {
        keys,
        total: {
          revenue: trendTotal.map((t) => t.revenue),
          expenses: trendTotal.map((t) => t.expenses),
          net: trendTotal.map((t) => round2(t.revenue - t.expenses)),
        },
        // Per center, headers rolled up — the FE picks up to 5 to plot.
        byCenter: Object.fromEntries(
          inScope
            .map((c) => {
              const series = keys.map(() => emptyTotals());
              for (const id of subtree(all, c.id)) {
                const s = trendByCenter.get(id);
                if (s) s.forEach((t, i) => addTotals(series[i], t));
              }
              return [
                c.id,
                {
                  revenue: series.map((t) => t.revenue),
                  expenses: series.map((t) => t.expenses),
                },
              ] as const;
            })
            .filter(
              ([, s]) =>
                s.revenue.some((v) => v !== 0) ||
                s.expenses.some((v) => v !== 0),
            ),
        ),
      },
      // Σ centers + unallocated = income-statement net profit for this window / branch.
      reconciliation: scoped
        ? null
        : {
            allocatedNet: round2(allocated.revenue - allocated.expenses),
            unallocatedNet: round2(unallocated.revenue - unallocated.expenses),
            totalNet: round2(
              allocated.revenue -
                allocated.expenses +
                unallocated.revenue -
                unallocated.expenses,
            ),
          },
    };
  }

  private async branchNames(ids: string[]): Promise<Map<string, string>> {
    if (!ids.length) return new Map();
    const rows = await this.dataSource.query<{ id: string; name: string }[]>(
      `SELECT id, name FROM branches WHERE id IN (${ids.map(() => '?').join(',')})`,
      ids,
    );
    return new Map(rows.map((r) => [r.id, r.name]));
  }

  // ---------------------------------------------------------------- drill-down
  /** The center's subtree ids, or null for the unallocated bucket. */
  private async target(id: string) {
    const all = await this.centers();
    if (id === UNALLOCATED)
      return { all, center: null, ids: null as string[] | null };
    const center = all.find((c) => c.id === id);
    if (!center) throw new NotFoundException('مركز التكلفة غير موجود');
    return { all, center, ids: subtree(all, id) };
  }

  async detail(id: string, q: CostCenterDetailQueryDto, scope: BranchScope) {
    const { all, center, ids } = await this.target(id);
    const { current, compare, bucket, keys } = this.windows(q);
    const f = this.filter(current, q, scope, ids, ids === null);
    const from = `FROM journal_entry_lines l
           JOIN journal_entries je ON je.id = l.journal_entry_id
           JOIN chart_of_accounts a ON a.id = l.account_id`;

    const [accounts, trendRaw, byCenterRaw, cmpRaw] = await Promise.all([
      this.dataSource.query<
        {
          accountId: string;
          code: string;
          name: string;
          type: string;
          subType: string | null;
          d: string;
          c: string;
          n_lines: string;
        }[]
      >(
        `SELECT l.account_id AS accountId, a.account_code AS code, a.account_name_ar AS name,
                a.account_type AS type, a.account_sub_type AS subType,
                COALESCE(SUM(l.debit), 0) AS d, COALESCE(SUM(l.credit), 0) AS c, COUNT(*) AS n_lines
           ${from} WHERE ${f.where}
          GROUP BY l.account_id, a.account_code, a.account_name_ar, a.account_type, a.account_sub_type
          ORDER BY a.account_code`,
        f.params,
      ),
      this.dataSource.query<
        { bucket: string; type: string; d: string; c: string }[]
      >(
        `SELECT ${bucketSql(bucket)} AS bucket, a.account_type AS type,
                COALESCE(SUM(l.debit), 0) AS d, COALESCE(SUM(l.credit), 0) AS c
           ${from} WHERE ${f.where}
          GROUP BY ${bucketSql(bucket)}, a.account_type`,
        f.params,
      ),
      center?.isHeader
        ? this.dataSource.query<
            { centerId: string; type: string; d: string; c: string }[]
          >(
            `SELECT l.cost_center_id AS centerId, a.account_type AS type,
                    COALESCE(SUM(l.debit), 0) AS d, COALESCE(SUM(l.credit), 0) AS c
               ${from} WHERE ${f.where}
              GROUP BY l.cost_center_id, a.account_type`,
            f.params,
          )
        : Promise.resolve([]),
      compare
        ? (() => {
            const cf = this.filter(compare, q, scope, ids, ids === null);
            return this.dataSource.query<
              { type: string; d: string; c: string }[]
            >(
              `SELECT a.account_type AS type, COALESCE(SUM(l.debit), 0) AS d, COALESCE(SUM(l.credit), 0) AS c
                 ${from} WHERE ${cf.where} GROUP BY a.account_type`,
              cf.params,
            );
          })()
        : Promise.resolve(null),
    ]);

    const totals = emptyTotals();
    const accountRows = accounts.map((r) => {
      const t = splitMovement(r.type, n(r.d), n(r.c));
      addTotals(totals, t);
      return {
        accountId: r.accountId,
        accountCode: r.code,
        accountName: r.name,
        accountType: r.type,
        subType: r.subType,
        subTypeLabel: r.subType
          ? (ACCOUNT_SUBTYPE_LABELS[r.subType as AccountSubType] ?? r.subType)
          : null,
        debit: round2(n(r.d)),
        credit: round2(n(r.c)),
        // natural side: revenue = credit − debit, expense = debit − credit
        net: round2(r.type === 'revenue' ? t.revenue : t.expenses),
        lines: n(r.n_lines),
      };
    });

    const series = keys.map(() => emptyTotals());
    const idx = new Map(keys.map((k, i) => [k, i]));
    for (const r of trendRaw) {
      const i = idx.get(r.bucket);
      if (i != null)
        addTotals(series[i], splitMovement(r.type, n(r.d), n(r.c)));
    }

    let children: {
      id: string;
      code: string;
      name: string;
      revenue: number;
      expenses: number;
      net: number;
    }[] = [];
    if (center?.isHeader) {
      const ownMap = new Map<string, Totals>();
      for (const r of byCenterRaw)
        addTotals(
          ownMap.get(r.centerId) ??
            ownMap.set(r.centerId, emptyTotals()).get(r.centerId)!,
          splitMovement(r.type, n(r.d), n(r.c)),
        );
      const rolled = rollUp(all, ownMap);
      children = all
        .filter((c) => c.parentId === center.id)
        .map((c) => {
          const t = rolled.get(c.id) ?? emptyTotals();
          return {
            id: c.id,
            code: c.code,
            name: c.name,
            revenue: t.revenue,
            expenses: t.expenses,
            net: round2(t.revenue - t.expenses),
          };
        });
    }

    let cmp: Totals | null = null;
    if (cmpRaw) {
      cmp = emptyTotals();
      for (const r of cmpRaw)
        addTotals(cmp, splitMovement(r.type, n(r.d), n(r.c)));
    }

    const parent = center?.parentId
      ? all.find((c) => c.id === center.parentId)
      : null;
    const linkedBranches = ids?.length
      ? await this.dataSource.query<{ id: string; name: string }[]>(
          `SELECT id, name FROM branches WHERE deleted_at IS NULL AND sales_cost_center_id IN (${ids.map(() => '?').join(',')})`,
          ids,
        )
      : [];

    return {
      period: { from: current.from, to: current.to, bucket },
      compare: compare ?? null,
      fiscalYearId: await this.fiscalYearFor(current),
      center: center
        ? {
            id: center.id,
            code: center.code,
            name: center.name,
            nameEn: center.nameEn,
            type: center.type,
            isHeader: center.isHeader,
            isActive: center.isActive,
            notes: center.notes,
            parent: parent
              ? { id: parent.id, code: parent.code, name: parent.name }
              : null,
            linkedBranches,
          }
        : null,
      totals: {
        revenue: totals.revenue,
        expenses: totals.expenses,
        net: round2(totals.revenue - totals.expenses),
        showsProfit: center ? showsProfit(center.type, totals.revenue) : true,
        compare: cmp
          ? { ...cmp, net: round2(cmp.revenue - cmp.expenses) }
          : null,
        expenseChangePct: cmp ? changePct(totals.expenses, cmp.expenses) : null,
        // D1
        budget: null,
      },
      accounts: accountRows,
      children,
      trend: {
        keys,
        revenue: series.map((t) => t.revenue),
        expenses: series.map((t) => t.expenses),
        net: series.map((t) => round2(t.revenue - t.expenses)),
      },
    };
  }

  async lines(id: string, q: CostCenterLinesQueryDto, scope: BranchScope) {
    const { ids } = await this.target(id);
    const { current } = this.windows({ ...q, compare: 'none' });
    const f = this.filter(current, q, scope, ids, ids === null);
    const parts = [f.where];
    const params = [...f.params];
    if (q.accountId) {
      parts.push('l.account_id = ?');
      params.push(q.accountId);
    }
    if (q.section)
      parts.push(
        q.section === 'revenue'
          ? "a.account_type = 'revenue'"
          : "a.account_type = 'expense'",
      );
    const s = q.search?.trim();
    if (s) {
      const like = `%${s.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
      parts.push(
        '(je.entry_number LIKE ? OR je.source_number LIKE ? OR je.description LIKE ? OR l.description LIKE ? OR a.account_code LIKE ? OR a.account_name_ar LIKE ?)',
      );
      params.push(like, like, like, like, like, like);
    }
    const where = parts.join(' AND ');
    const from = `FROM journal_entry_lines l
           JOIN journal_entries je ON je.id = l.journal_entry_id
           JOIN chart_of_accounts a ON a.id = l.account_id`;
    const page = q.page ?? 1;
    const perPage = q.perPage ?? 25;

    const [[agg], rows] = await Promise.all([
      this.dataSource.query<{ total: string; d: string; c: string }[]>(
        `SELECT COUNT(*) AS total, COALESCE(SUM(l.debit), 0) AS d, COALESCE(SUM(l.credit), 0) AS c ${from} WHERE ${where}`,
        params,
      ),
      this.dataSource.query<Record<string, unknown>[]>(
        `SELECT l.id, je.id AS entryId, je.entry_number AS entryNumber, je.entry_date AS entryDate,
                je.source_type AS sourceType, je.source_id AS sourceId, je.source_number AS sourceNumber,
                je.status, COALESCE(NULLIF(l.description, ''), je.description) AS description,
                a.id AS accountId, a.account_code AS accountCode, a.account_name_ar AS accountName, a.account_type AS accountType,
                l.debit, l.credit, l.branch_id AS branchId, b.name AS branchName,
                cc.code AS centerCode, cc.name AS centerName
           ${from}
           LEFT JOIN branches b ON b.id = l.branch_id
           LEFT JOIN cost_centers cc ON cc.id = l.cost_center_id
          WHERE ${where}
          ORDER BY je.entry_date DESC, je.entry_number DESC, l.line_number
          LIMIT ? OFFSET ?`,
        [...params, perPage, (page - 1) * perPage],
      ),
    ]);

    // Counterparty = the customer / supplier / employee named on the entry's lines
    // (P&L lines rarely carry one; the receivable / payable line does).
    const entryIds = [...new Set(rows.map((r) => String(r.entryId)))];
    const parties = new Map<string, { kind: string; name: string }>();
    if (entryIds.length) {
      const pr = await this.dataSource.query<
        {
          entryId: string;
          customer: string | null;
          supplier: string | null;
          employee: string | null;
        }[]
      >(
        `SELECT l.journal_entry_id AS entryId, MAX(cu.name) AS customer, MAX(su.name) AS supplier, MAX(em.name) AS employee
           FROM journal_entry_lines l
           LEFT JOIN customers cu ON cu.id = l.customer_id
           LEFT JOIN suppliers su ON su.id = l.supplier_id
           LEFT JOIN employees em ON em.id = l.employee_id
          WHERE l.journal_entry_id IN (${entryIds.map(() => '?').join(',')})
          GROUP BY l.journal_entry_id`,
        entryIds,
      );
      for (const p of pr) {
        if (p.customer)
          parties.set(p.entryId, { kind: 'customer', name: p.customer });
        else if (p.supplier)
          parties.set(p.entryId, { kind: 'supplier', name: p.supplier });
        else if (p.employee)
          parties.set(p.entryId, { kind: 'employee', name: p.employee });
      }
    }

    const dateOnly = (v: unknown) =>
      v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
    return {
      period: { from: current.from, to: current.to },
      page,
      perPage,
      total: n(agg?.total),
      totals: { debit: round2(n(agg?.d)), credit: round2(n(agg?.c)) },
      rows: rows.map((r) => ({
        id: String(r.id),
        entryId: String(r.entryId),
        entryNumber: String(r.entryNumber),
        entryDate: dateOnly(r.entryDate),
        status: String(r.status),
        sourceType: String(r.sourceType),
        sourceId: (r.sourceId as string | null) ?? null,
        sourceNumber: (r.sourceNumber as string | null) ?? null,
        description: (r.description as string | null) ?? null,
        accountId: String(r.accountId),
        accountCode: String(r.accountCode),
        accountName: String(r.accountName),
        accountType: String(r.accountType),
        debit: round2(n(r.debit)),
        credit: round2(n(r.credit)),
        branchId: (r.branchId as string | null) ?? null,
        branchName: (r.branchName as string | null) ?? null,
        centerCode: (r.centerCode as string | null) ?? null,
        centerName: (r.centerName as string | null) ?? null,
        party: parties.get(String(r.entryId)) ?? null,
      })),
    };
  }
}
