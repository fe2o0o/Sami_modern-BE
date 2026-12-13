import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { FiscalYear } from '../fiscal-year/entities/fiscal-year.entity';
import { AccountingPeriod } from '../accounting-period/entities/accounting-period.entity';
import { resolveReportRange } from '../accounting-report/report-range.util';
import { FinancialStatementQueryDto } from '../accounting-report/dto/financial-statement-query.dto';
import { JournalSourceType } from '../journal-entry/enums/journal-entry.enum';
import { round2 } from '../journal-entry/journal-entry.rules';
import { BranchScope } from '../../common/utils/branch-scope.util';

export type CenterSection = 'revenue' | 'cogs' | 'expense';

export interface ReportCenter {
  id: string;
  code: string;
  name: string;
  type: string;
  parentId: string | null;
  level: number;
  isHeader: boolean;
}

export interface CenterIncomeRow {
  accountId: string;
  accountCode: string;
  accountName: string;
  section: CenterSection;
  /** Signed so a positive number is income for revenue and cost for cogs / expense. Key '' = no center. */
  amounts: Record<string, number>;
  total: number;
}

export interface CenterIncomeReport {
  period: { from: string; to: string };
  /** Every center (headers included, for rolling up) — the FE picks the columns. */
  centers: ReportCenter[];
  rows: CenterIncomeRow[];
}

export interface UnallocatedRow {
  accountId: string;
  accountCode: string;
  accountName: string;
  section: CenterSection;
  sourceType: string;
  lines: number;
  amount: number;
}

export interface ProductionCenterRow {
  centerId: string;
  month: string; // YYYY-MM
  /** Workers' stage wages loaded onto products (cost of the center, fully absorbed). */
  directWages: number;
  /** Expenses booked on the center (debits on expense accounts). */
  overheadActual: number;
  /** Overhead charged into production (credits on expense accounts — the internal fee). */
  overheadAbsorbed: number;
  /** actual − absorbed: > 0 under-absorbed (the products carry less than the center spent). */
  difference: number;
}

export interface ProductionCenterReport {
  period: { from: string; to: string };
  centers: ReportCenter[];
  rows: ProductionCenterRow[];
}

export interface MakeOrBuyRow {
  productId: string;
  productName: string | null;
  mode: 'internal' | 'external';
  orders: number;
  quantity: number;
  materialCost: number;
  laborCost: number;
  feeCost: number;
  totalCost: number;
  unitCost: number;
}

/**
 * Cost-center reports (phase 3). Ledger basis: POSTED lines, the year-end
 * closing excluded — the same as the income statement, so the «total» column
 * of the centers report equals the income statement for the same window.
 */
@Injectable()
export class CostCenterReportService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(FiscalYear)
    private readonly fiscalYears: Repository<FiscalYear>,
    @InjectRepository(AccountingPeriod)
    private readonly periods: Repository<AccountingPeriod>,
  ) {}

  /** Shared WHERE for posted P&L lines in the window, branch-scoped. */
  private async window(
    query: FinancialStatementQueryDto,
    scope: BranchScope,
  ): Promise<{ from: string; to: string; where: string; params: unknown[] }> {
    const { from, to } = await resolveReportRange(
      this.fiscalYears,
      this.periods,
      query,
    );
    const parts = [
      'je.is_posted = 1',
      'je.entry_date >= ?',
      'je.entry_date <= ?',
      'je.source_type <> ?',
      "a.account_type IN ('revenue','expense')",
    ];
    const params: unknown[] = [from, to, JournalSourceType.FISCAL_YEAR_CLOSING];
    if (query.branchId) {
      parts.push('l.branch_id = ?');
      params.push(query.branchId);
    }
    if (scope !== null) {
      if (!scope.length) parts.push('1 = 0');
      else {
        parts.push(`l.branch_id IN (${scope.map(() => '?').join(',')})`);
        params.push(...scope);
      }
    }
    return { from, to, where: parts.join(' AND '), params };
  }

  private section(type: string, subType: string | null): CenterSection {
    if (type === 'revenue') return 'revenue';
    return subType === 'cogs' ? 'cogs' : 'expense';
  }

  private centers(): Promise<ReportCenter[]> {
    return this.dataSource
      .query<
        {
          id: string;
          code: string;
          name: string;
          type: string;
          parentId: string | null;
          level: number;
          isHeader: number | string;
        }[]
      >(
        `SELECT id, code, name, type, parent_id AS parentId, level, is_header AS isHeader
           FROM cost_centers WHERE deleted_at IS NULL ORDER BY code`,
      )
      .then((rows) =>
        rows.map((r) => ({
          ...r,
          level: Number(r.level),
          isHeader: Number(r.isHeader) === 1,
        })),
      );
  }

  // ---------------------------------------------------------------
  /** Income statement by cost center: rows = accounts, columns = centers ('' = unallocated). */
  async income(
    query: FinancialStatementQueryDto,
    scope: BranchScope,
  ): Promise<CenterIncomeReport> {
    const w = await this.window(query, scope);
    const raw = await this.dataSource.query<
      {
        accountId: string;
        code: string;
        nameAr: string;
        type: string;
        subType: string | null;
        centerId: string | null;
        d: string;
        c: string;
      }[]
    >(
      `SELECT l.account_id AS accountId, a.account_code AS code, a.account_name_ar AS nameAr,
              a.account_type AS type, a.account_sub_type AS subType, l.cost_center_id AS centerId,
              COALESCE(SUM(l.debit), 0) AS d, COALESCE(SUM(l.credit), 0) AS c
         FROM journal_entry_lines l
         JOIN journal_entries je ON je.id = l.journal_entry_id
         JOIN chart_of_accounts a ON a.id = l.account_id
        WHERE ${w.where}
        GROUP BY l.account_id, a.account_code, a.account_name_ar, a.account_type, a.account_sub_type, l.cost_center_id`,
      w.params,
    );
    const byAccount = new Map<string, CenterIncomeRow>();
    for (const r of raw) {
      const section = this.section(r.type, r.subType);
      const amount = round2(
        section === 'revenue'
          ? Number(r.c) - Number(r.d)
          : Number(r.d) - Number(r.c),
      );
      const row = byAccount.get(r.accountId) ?? {
        accountId: r.accountId,
        accountCode: r.code,
        accountName: r.nameAr,
        section,
        amounts: {},
        total: 0,
      };
      const key = r.centerId ?? '';
      row.amounts[key] = round2((row.amounts[key] ?? 0) + amount);
      row.total = round2(row.total + amount);
      byAccount.set(r.accountId, row);
    }
    const rows = [...byAccount.values()]
      .filter((r) => Object.values(r.amounts).some((v) => Math.abs(v) >= 0.005))
      .sort((a, b) => a.accountCode.localeCompare(b.accountCode));
    return {
      period: { from: w.from, to: w.to },
      centers: await this.centers(),
      rows,
    };
  }

  // ---------------------------------------------------------------
  /** Revenue / expense lines with no center, by account and source document type. */
  async unallocated(
    query: FinancialStatementQueryDto,
    scope: BranchScope,
  ): Promise<{ period: { from: string; to: string }; rows: UnallocatedRow[] }> {
    const w = await this.window(query, scope);
    const raw = await this.dataSource.query<
      {
        accountId: string;
        code: string;
        nameAr: string;
        type: string;
        subType: string | null;
        sourceType: string;
        n: string | number;
        d: string;
        c: string;
      }[]
    >(
      `SELECT l.account_id AS accountId, a.account_code AS code, a.account_name_ar AS nameAr,
              a.account_type AS type, a.account_sub_type AS subType, je.source_type AS sourceType,
              COUNT(*) AS n, COALESCE(SUM(l.debit), 0) AS d, COALESCE(SUM(l.credit), 0) AS c
         FROM journal_entry_lines l
         JOIN journal_entries je ON je.id = l.journal_entry_id
         JOIN chart_of_accounts a ON a.id = l.account_id
        WHERE ${w.where} AND l.cost_center_id IS NULL
        GROUP BY l.account_id, a.account_code, a.account_name_ar, a.account_type, a.account_sub_type, je.source_type
        ORDER BY a.account_code, je.source_type`,
      w.params,
    );
    const rows = raw.map((r) => {
      const section = this.section(r.type, r.subType);
      return {
        accountId: r.accountId,
        accountCode: r.code,
        accountName: r.nameAr,
        section,
        sourceType: r.sourceType,
        lines: Number(r.n),
        amount: round2(
          section === 'revenue'
            ? Number(r.c) - Number(r.d)
            : Number(r.d) - Number(r.c),
        ),
      };
    });
    return { period: { from: w.from, to: w.to }, rows };
  }

  // ---------------------------------------------------------------
  /**
   * Production centers by month: direct stage wages loaded, overhead actually
   * spent (expense debits) vs absorbed into production (expense credits — the
   * internal fee), and the under / over absorption. Shared expenses allocated in
   * or out («توزيع») count in the actual overhead, never as absorption.
   */
  async production(
    query: FinancialStatementQueryDto,
    scope: BranchScope,
  ): Promise<ProductionCenterReport> {
    const w = await this.window(query, scope);
    const centers = (await this.centers()).filter(
      (c) => c.type === 'production',
    );
    const leafIds = centers.filter((c) => !c.isHeader).map((c) => c.id);
    if (!leafIds.length)
      return { period: { from: w.from, to: w.to }, centers, rows: [] };
    const inCenters = leafIds.map(() => '?').join(',');

    const overhead = await this.dataSource.query<
      { centerId: string; m: string; d: string; c: string }[]
    >(
      `SELECT l.cost_center_id AS centerId, DATE_FORMAT(je.entry_date, '%Y-%m') AS m,
              COALESCE(SUM(CASE WHEN je.source_type = ? THEN l.debit - l.credit ELSE l.debit END), 0) AS d,
              COALESCE(SUM(CASE WHEN je.source_type = ? THEN 0 ELSE l.credit END), 0) AS c
         FROM journal_entry_lines l
         JOIN journal_entries je ON je.id = l.journal_entry_id
         JOIN chart_of_accounts a ON a.id = l.account_id
        WHERE ${w.where} AND a.account_type = 'expense' AND l.cost_center_id IN (${inCenters})
        GROUP BY l.cost_center_id, DATE_FORMAT(je.entry_date, '%Y-%m')`,
      [
        JournalSourceType.COST_ALLOCATION,
        JournalSourceType.COST_ALLOCATION,
        ...w.params,
        ...leafIds,
      ],
    );

    // Stage-wage entries (and their reversals): the debit loaded onto the product, by its center.
    const wageWhere = w.where.replace(
      "a.account_type IN ('revenue','expense')",
      "a.account_type NOT IN ('revenue','expense')",
    );
    const wages = await this.dataSource.query<
      { centerId: string; m: string; amount: string }[]
    >(
      `SELECT l.cost_center_id AS centerId, DATE_FORMAT(je.entry_date, '%Y-%m') AS m,
              COALESCE(SUM(l.debit - l.credit), 0) AS amount
         FROM journal_entry_lines l
         JOIN journal_entries je ON je.id = l.journal_entry_id
         JOIN chart_of_accounts a ON a.id = l.account_id
        WHERE ${wageWhere} AND l.cost_center_id IN (${inCenters})
          AND je.source_type = ?
          AND (je.id IN (SELECT wage_journal_entry_id FROM manufacturing_order_stages WHERE wage_journal_entry_id IS NOT NULL)
               OR je.reversal_of_journal_entry_id IN (SELECT wage_journal_entry_id FROM manufacturing_order_stages WHERE wage_journal_entry_id IS NOT NULL))
        GROUP BY l.cost_center_id, DATE_FORMAT(je.entry_date, '%Y-%m')`,
      [...w.params, ...leafIds, JournalSourceType.MANUFACTURING],
    );

    const key = (c: string, m: string) => `${c}|${m}`;
    const map = new Map<string, ProductionCenterRow>();
    const get = (centerId: string, month: string) => {
      const k = key(centerId, month);
      let r = map.get(k);
      if (!r) {
        r = {
          centerId,
          month,
          directWages: 0,
          overheadActual: 0,
          overheadAbsorbed: 0,
          difference: 0,
        };
        map.set(k, r);
      }
      return r;
    };
    for (const o of overhead) {
      const r = get(o.centerId, o.m);
      r.overheadActual = round2(Number(o.d));
      r.overheadAbsorbed = round2(Number(o.c));
    }
    for (const x of wages)
      get(x.centerId, x.m).directWages = round2(Number(x.amount));
    const rows = [...map.values()]
      .map((r) => ({
        ...r,
        difference: round2(r.overheadActual - r.overheadAbsorbed),
      }))
      .sort(
        (a, b) =>
          a.month.localeCompare(b.month) ||
          a.centerId.localeCompare(b.centerId),
      );
    return { period: { from: w.from, to: w.to }, centers, rows };
  }

  // ---------------------------------------------------------------
  /** Made in-house vs by an outside factory: unit cost per product (produced orders in the window). */
  async makeOrBuy(
    query: FinancialStatementQueryDto,
    scope: BranchScope,
  ): Promise<{ period: { from: string; to: string }; rows: MakeOrBuyRow[] }> {
    const { from, to } = await resolveReportRange(
      this.fiscalYears,
      this.periods,
      query,
    );
    const parts = [
      "o.status IN ('produced','done')",
      'o.produced_at IS NOT NULL',
      'DATE(o.produced_at) >= ?',
      'DATE(o.produced_at) <= ?',
      'o.deleted_at IS NULL',
    ];
    const params: unknown[] = [from, to];
    if (query.branchId) {
      parts.push('o.branch_id = ?');
      params.push(query.branchId);
    }
    if (scope !== null) {
      if (!scope.length) parts.push('1 = 0');
      else {
        parts.push(`o.branch_id IN (${scope.map(() => '?').join(',')})`);
        params.push(...scope);
      }
    }
    const raw = await this.dataSource.query<
      {
        productId: string;
        productName: string | null;
        mode: 'internal' | 'external';
        n: string | number;
        q: string;
        mat: string;
        lab: string;
        fee: string;
        tot: string;
      }[]
    >(
      `SELECT o.product_id AS productId, MAX(o.product_name) AS productName,
              CASE WHEN o.factory_supplier_id IS NULL THEN 'internal' ELSE 'external' END AS mode,
              COUNT(*) AS n, COALESCE(SUM(o.quantity), 0) AS q,
              COALESCE(SUM(o.direct_material_cost), 0) AS mat, COALESCE(SUM(o.labor_cost), 0) AS lab,
              COALESCE(SUM(o.manufacturing_fee), 0) AS fee, COALESCE(SUM(o.total_cost), 0) AS tot
         FROM manufacturing_orders o
        WHERE ${parts.join(' AND ')}
        GROUP BY o.product_id, CASE WHEN o.factory_supplier_id IS NULL THEN 'internal' ELSE 'external' END
        ORDER BY MAX(o.product_name)`,
      params,
    );
    const rows = raw.map((r) => {
      const quantity = Number(r.q);
      const totalCost = round2(Number(r.tot));
      return {
        productId: r.productId,
        productName: r.productName,
        mode: r.mode,
        orders: Number(r.n),
        quantity,
        materialCost: round2(Number(r.mat)),
        laborCost: round2(Number(r.lab)),
        feeCost: round2(Number(r.fee)),
        totalCost,
        unitCost: quantity > 0 ? round2(totalCost / quantity) : 0,
      };
    });
    return { period: { from, to }, rows };
  }
}
