import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { BranchScope } from '../../common/utils/branch-scope.util';
import { businessToday } from '../../common/utils/business-date.util';
import { paginate } from '../../common/utils/pagination.util';
import { FcWindow, FinancialCenterLedgerService } from '../financial-center/financial-center-ledger.service';
import { FinancialCenterLiquidityService } from '../financial-center/financial-center-liquidity.service';
import { changePct } from '../financial-center/financial-center-math';
import { QUICK_SALE_CUSTOMER_CODE } from '../sales-invoice/quick-sale.service';
import { SalesDashboardQueryDto } from './dto/sales-dashboard-query.dto';
import {
  EPS,
  Grouping,
  autoGrouping,
  collectionRate,
  customerSegment,
  groupKey,
  groupKeys,
  highValueSet,
  invoiceSettlement,
  pct,
  round2,
  salesTotals,
} from './sales-dashboard-math';
import {
  CUSTOMER_TXN_BRANCH,
  CUSTOMER_TXN_FROM,
  IS_COLLECTION,
  POSTED_INVOICE,
  POSTED_RETURN,
  branchWhere,
  num,
} from './sales-dashboard-sql';

type Window = { from: string; to: string };
interface DayRow {
  d: string;
  [k: string]: unknown;
}

/** Customers inactive for longer than this before the period are no longer "inactive" but lost. */
const INACTIVE_LOOKBACK_DAYS = 365;

/**
 * Sales dashboard — server-side aggregates over the sales documents and the
 * customer subledger. Every figure follows the existing posting rules:
 *  - sales = POSTED invoices by invoice date; returns = POSTED returns by return date
 *  - amounts are before VAT (what the revenue account receives) unless named
 *    "billed" / "total" (incl. VAT, what the customer owes or pays)
 *  - collections / balances = customer subledger, branch taken from the source document
 * Reversed and cancelled invoices are excluded (a reversal flips the status).
 */
@Injectable()
export class SalesDashboardService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly ledger: FinancialCenterLedgerService,
    private readonly liquidity: FinancialCenterLiquidityService,
  ) {}

  // =========================================================
  // PERFORMANCE — KPIs, trend, breakdowns
  // =========================================================
  async performance(q: SalesDashboardQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    const grouping: Grouping = q.grouping ?? autoGrouping(w.from, w.to);
    const [cur, prev, payment, status, branches, people] = await Promise.all([
      this.periodFigures(w, q.branchId, scope),
      w.compare ? this.periodFigures(w.compare, q.branchId, scope) : Promise.resolve(null),
      this.paymentMethods(w, q.branchId, scope),
      this.statuses(w, q.branchId, scope),
      this.byBranch(w, q.branchId, scope),
      this.bySalesperson(w, q.branchId, scope),
    ]);

    const kpi = (c: number | null, p: number | null | undefined) => ({ value: c, previous: p ?? null, changePct: c == null || p == null ? null : changePct(c, p) });
    const ct = cur.totals;
    const pt = prev?.totals ?? null;
    return {
      period: { from: w.from, to: w.to },
      compare: w.compare,
      grouping,
      kpis: {
        grossSales: kpi(ct.gross, pt?.gross),
        discounts: kpi(ct.discounts, pt?.discounts),
        returns: kpi(ct.returns, pt?.returns),
        netSales: kpi(ct.netSales, pt?.netSales),
        invoiceCount: kpi(ct.invoiceCount, pt?.invoiceCount),
        averageOrderValue: kpi(ct.averageOrderValue, pt?.averageOrderValue),
        returnRate: kpi(ct.returnRate, pt?.returnRate),
        collections: kpi(cur.collected, prev?.collected),
        billed: kpi(cur.billed, prev?.billed),
        collectionRate: kpi(collectionRate(cur.collected, cur.billed), prev ? collectionRate(prev.collected, prev.billed) : null),
        /** Customer balances at the period end (incl. VAT) — NOT money collected. */
        receivables: kpi(cur.receivables, prev?.receivables),
      },
      trend: this.trend(w, grouping, cur.days, prev?.days ?? null),
      paymentMethods: payment,
      statuses: status,
      branches,
      salespeople: people,
    };
  }

  /** Daily figures of one window + its totals. */
  private async periodFigures(win: Window, branchId: string | undefined, scope: BranchScope) {
    const bi = branchWhere('si.branch_id', branchId, scope);
    const br = branchWhere('sr.branch_id', branchId, scope);
    const bc = branchWhere(CUSTOMER_TXN_BRANCH, branchId, scope);
    const [inv, ret, col, bal] = await Promise.all([
      this.dataSource.query(
        `SELECT DATE_FORMAT(si.invoice_date,'%Y-%m-%d') d, COUNT(*) n, SUM(si.subtotal) gross, SUM(si.discount_amount) disc,
                SUM(si.taxable_amount) net, SUM(si.total_amount) total
           FROM sales_invoices si
          WHERE ${POSTED_INVOICE} AND si.invoice_date BETWEEN ? AND ?${bi.sql}
          GROUP BY d`,
        [win.from, win.to, ...bi.params],
      ) as Promise<DayRow[]>,
      this.dataSource.query(
        `SELECT DATE_FORMAT(sr.return_date,'%Y-%m-%d') d, COUNT(*) n, SUM(sr.taxable_amount) net, SUM(sr.total_amount) total
           FROM sales_returns sr
          WHERE ${POSTED_RETURN} AND sr.return_date BETWEEN ? AND ?${br.sql}
          GROUP BY d`,
        [win.from, win.to, ...br.params],
      ) as Promise<DayRow[]>,
      this.dataSource.query(
        `SELECT DATE_FORMAT(t.transaction_date,'%Y-%m-%d') d, SUM(t.credit - t.debit) amt
           ${CUSTOMER_TXN_FROM}
          WHERE t.deleted_at IS NULL AND ${IS_COLLECTION} AND t.transaction_date BETWEEN ? AND ?${bc.sql}
          GROUP BY d`,
        [win.from, win.to, ...bc.params],
      ) as Promise<DayRow[]>,
      this.dataSource.query(
        `SELECT COALESCE(SUM(t.debit - t.credit),0) bal ${CUSTOMER_TXN_FROM}
          WHERE t.deleted_at IS NULL AND t.transaction_date <= ?${bc.sql}`,
        [win.to, ...bc.params],
      ) as Promise<{ bal: string }[]>,
    ]);

    const sum = (rows: DayRow[], k: string) => rows.reduce((s, r) => s + num(r[k]), 0);
    const totals = salesTotals({
      gross: sum(inv, 'gross'),
      discounts: sum(inv, 'disc'),
      invoiced: sum(inv, 'net'),
      returns: sum(ret, 'net'),
      invoiceCount: sum(inv, 'n'),
    });
    return {
      totals,
      returnCount: sum(ret, 'n'),
      /** Billed to customers incl. VAT, net of returns — the collection rate's base. */
      billed: round2(sum(inv, 'total') - sum(ret, 'total')),
      collected: round2(sum(col, 'amt')),
      receivables: round2(num(bal[0]?.bal)),
      days: { inv, ret, col },
    };
  }

  /** Net sales, returns and collections per bucket; the comparison window aligned bucket by bucket. */
  private trend(w: FcWindow, g: Grouping, cur: { inv: DayRow[]; ret: DayRow[]; col: DayRow[] }, prev: { inv: DayRow[]; ret: DayRow[]; col: DayRow[] } | null) {
    const fold = (win: Window, days: { inv: DayRow[]; ret: DayRow[]; col: DayRow[] }) => {
      const keys = groupKeys(win.from, win.to, g);
      const map = new Map(keys.map((k) => [k, { invoiced: 0, returns: 0, collections: 0, invoices: 0 }]));
      const add = (rows: DayRow[], f: (e: { invoiced: number; returns: number; collections: number; invoices: number }, r: DayRow) => void) => {
        for (const r of rows) {
          const e = map.get(groupKey(r.d, g));
          if (e) f(e, r);
        }
      };
      add(days.inv, (e, r) => {
        e.invoiced += num(r.net);
        e.invoices += num(r.n);
      });
      add(days.ret, (e, r) => (e.returns += num(r.net)));
      add(days.col, (e, r) => (e.collections += num(r.amt)));
      return keys.map((k) => {
        const e = map.get(k)!;
        return { bucket: k, netSales: round2(e.invoiced - e.returns), returns: round2(e.returns), collections: round2(e.collections), invoices: e.invoices };
      });
    };
    const current = fold(w, cur);
    const previous = w.compare && prev ? fold(w.compare, prev) : null;
    return current.map((c, i) => ({ ...c, previousNetSales: previous ? previous[i]?.netSales ?? null : null, previousBucket: previous?.[i]?.bucket ?? null }));
  }

  /** Posted invoices by how they were settled: credit (deferred), treasury cash, bank. Amounts incl. VAT. */
  private async paymentMethods(w: Window, branchId: string | undefined, scope: BranchScope) {
    const b = branchWhere('si.branch_id', branchId, scope);
    const [rows, treasuries, banks] = await Promise.all([
      this.dataSource.query(
        `SELECT si.payment_type pt, si.cash_account_id acc, si.cash_splits splits, si.total_amount total
           FROM sales_invoices si WHERE ${POSTED_INVOICE} AND si.invoice_date BETWEEN ? AND ?${b.sql}`,
        [w.from, w.to, ...b.params],
      ) as Promise<{ pt: string; acc: string | null; splits: unknown; total: string }[]>,
      this.dataSource.query(`SELECT account_id a FROM treasuries`) as Promise<{ a: string }[]>,
      this.dataSource.query(`SELECT account_id a FROM bank_accounts`) as Promise<{ a: string }[]>,
    ]);
    const tAcc = new Set(treasuries.map((r) => r.a));
    const bAcc = new Set(banks.map((r) => r.a));
    const out = { credit: { amount: 0, count: 0 }, treasury: { amount: 0, count: 0 }, bank: { amount: 0, count: 0 }, other: { amount: 0, count: 0 } };
    const kindOf = (acc: string | null | undefined): 'treasury' | 'bank' | 'other' => (acc && tAcc.has(acc) ? 'treasury' : acc && bAcc.has(acc) ? 'bank' : 'other');
    for (const r of rows) {
      const total = num(r.total);
      if (r.pt === 'credit') {
        out.credit.amount += total;
        out.credit.count++;
        continue;
      }
      let splits: { cashAccountId?: string; treasuryId?: string | null; bankAccountId?: string | null; amount?: number }[] | null = null;
      try {
        const parsed = typeof r.splits === 'string' ? JSON.parse(r.splits) : r.splits;
        splits = Array.isArray(parsed) && parsed.length ? parsed : null;
      } catch {
        splits = null;
      }
      if (!splits) {
        const k = kindOf(r.acc);
        out[k].amount += total;
        out[k].count++;
        continue;
      }
      const kinds = new Set<string>();
      for (const s of splits) {
        const k = s.treasuryId ? 'treasury' : s.bankAccountId ? 'bank' : kindOf(s.cashAccountId);
        out[k].amount += num(s.amount);
        kinds.add(k);
      }
      for (const k of kinds) out[k as keyof typeof out].count++;
    }
    const total = out.credit.amount + out.treasury.amount + out.bank.amount + out.other.amount;
    return (Object.keys(out) as (keyof typeof out)[]).map((method) => ({
      method,
      amount: round2(out[method].amount),
      invoices: out[method].count,
      sharePct: pct(out[method].amount, total),
    }));
  }

  /** Every invoice dated in the period by document status (drafts and reversals included — that is the point). */
  private async statuses(w: Window, branchId: string | undefined, scope: BranchScope) {
    const b = branchWhere('si.branch_id', branchId, scope);
    const rows: { status: string; n: string; total: string }[] = await this.dataSource.query(
      `SELECT si.status, COUNT(*) n, COALESCE(SUM(si.total_amount),0) total FROM sales_invoices si
        WHERE si.deleted_at IS NULL AND si.invoice_date BETWEEN ? AND ?${b.sql} GROUP BY si.status`,
      [w.from, w.to, ...b.params],
    );
    const delivery: { status: string; n: string }[] = await this.dataSource.query(
      `SELECT si.delivery_status status, COUNT(*) n FROM sales_invoices si
        WHERE ${POSTED_INVOICE} AND si.invoice_date BETWEEN ? AND ?${b.sql} GROUP BY si.delivery_status`,
      [w.from, w.to, ...b.params],
    );
    return {
      document: ['posted', 'draft', 'reversed', 'cancelled'].map((s) => {
        const r = rows.find((x) => x.status === s);
        return { status: s, count: num(r?.n), amount: round2(num(r?.total)) };
      }),
      delivery: ['pending', 'partial', 'delivered', 'cancelled', 'not_applicable'].map((s) => ({ status: s, count: num(delivery.find((x) => x.status === s)?.n) })),
    };
  }

  /** Net sales per branch (before VAT), with the comparison period. */
  private async byBranch(w: FcWindow, branchId: string | undefined, scope: BranchScope) {
    const run = async (win: Window) => {
      const bi = branchWhere('si.branch_id', branchId, scope);
      const br = branchWhere('sr.branch_id', branchId, scope);
      const [inv, ret]: [{ b: string | null; n: string; net: string }[], { b: string | null; net: string }[]] = await Promise.all([
        this.dataSource.query(
          `SELECT si.branch_id b, COUNT(*) n, SUM(si.taxable_amount) net FROM sales_invoices si
            WHERE ${POSTED_INVOICE} AND si.invoice_date BETWEEN ? AND ?${bi.sql} GROUP BY si.branch_id`,
          [win.from, win.to, ...bi.params],
        ),
        this.dataSource.query(
          `SELECT sr.branch_id b, SUM(sr.taxable_amount) net FROM sales_returns sr
            WHERE ${POSTED_RETURN} AND sr.return_date BETWEEN ? AND ?${br.sql} GROUP BY sr.branch_id`,
          [win.from, win.to, ...br.params],
        ),
      ]);
      const m = new Map<string, { invoices: number; invoiced: number; returns: number }>();
      for (const r of inv) m.set(r.b ?? '', { invoices: num(r.n), invoiced: num(r.net), returns: 0 });
      for (const r of ret) {
        const e = m.get(r.b ?? '') ?? { invoices: 0, invoiced: 0, returns: 0 };
        e.returns += num(r.net);
        m.set(r.b ?? '', e);
      }
      return m;
    };
    const [cur, prev] = await Promise.all([run(w), w.compare ? run(w.compare) : Promise.resolve(null)]);
    const ids = [...new Set([...cur.keys(), ...(prev?.keys() ?? [])])];
    const names = await this.names('branches', ids.filter(Boolean));
    const total = [...cur.values()].reduce((s, e) => s + e.invoiced - e.returns, 0);
    return ids
      .map((id) => {
        const c = cur.get(id) ?? { invoices: 0, invoiced: 0, returns: 0 };
        const p = prev?.get(id);
        const net = round2(c.invoiced - c.returns);
        const pNet = p ? round2(p.invoiced - p.returns) : prev ? 0 : null;
        return {
          branchId: id || null,
          branchName: id ? names.get(id) ?? '—' : 'بدون فرع',
          netSales: net,
          invoices: c.invoices,
          returns: round2(c.returns),
          averageOrderValue: c.invoices ? round2(net / c.invoices) : null,
          sharePct: pct(net, total),
          previousNetSales: pNet,
          changePct: pNet == null ? null : changePct(net, pNet),
        };
      })
      .sort((a, b) => b.netSales - a.netSales);
  }

  /**
   * Salespeople = the employees on an invoice's commission lines (the only
   * salesperson link in the system). An invoice shared by two salespeople
   * counts fully for each — the rows can add up to more than total sales.
   * Invoices without a commission line are reported as "unassigned".
   */
  private async bySalesperson(w: Window, branchId: string | undefined, scope: BranchScope) {
    const bi = branchWhere('si.branch_id', branchId, scope);
    const br = branchWhere('sr.branch_id', branchId, scope);
    const pairs = `(SELECT DISTINCT sales_invoice_id, employee_id FROM sales_invoice_commissions WHERE deleted_at IS NULL)`;
    const [inv, ret, unassigned, unassignedRet]: [
      { id: string; n: string; net: string }[],
      { id: string; net: string }[],
      { n: string; net: string }[],
      { net: string }[],
    ] = await Promise.all([
      this.dataSource.query(
        `SELECT c.employee_id id, COUNT(*) n, SUM(si.taxable_amount) net
           FROM ${pairs} c JOIN sales_invoices si ON si.id = c.sales_invoice_id
          WHERE ${POSTED_INVOICE} AND si.invoice_date BETWEEN ? AND ?${bi.sql} GROUP BY c.employee_id`,
        [w.from, w.to, ...bi.params],
      ),
      this.dataSource.query(
        `SELECT c.employee_id id, SUM(sr.taxable_amount) net
           FROM ${pairs} c JOIN sales_returns sr ON sr.sales_invoice_id = c.sales_invoice_id
          WHERE ${POSTED_RETURN} AND sr.return_date BETWEEN ? AND ?${br.sql} GROUP BY c.employee_id`,
        [w.from, w.to, ...br.params],
      ),
      this.dataSource.query(
        `SELECT COUNT(*) n, COALESCE(SUM(si.taxable_amount),0) net FROM sales_invoices si
          WHERE ${POSTED_INVOICE} AND si.invoice_date BETWEEN ? AND ?${bi.sql}
            AND NOT EXISTS (SELECT 1 FROM sales_invoice_commissions c WHERE c.sales_invoice_id = si.id AND c.deleted_at IS NULL)`,
        [w.from, w.to, ...bi.params],
      ),
      this.dataSource.query(
        `SELECT COALESCE(SUM(sr.taxable_amount),0) net FROM sales_returns sr
          WHERE ${POSTED_RETURN} AND sr.return_date BETWEEN ? AND ?${br.sql}
            AND NOT EXISTS (SELECT 1 FROM sales_invoice_commissions c WHERE c.sales_invoice_id = sr.sales_invoice_id AND c.deleted_at IS NULL)`,
        [w.from, w.to, ...br.params],
      ),
    ]);
    const ids = [...new Set([...inv.map((r) => r.id), ...ret.map((r) => r.id)])];
    const emp: { id: string; name: string; name_en: string | null }[] = ids.length
      ? await this.dataSource.query(`SELECT id, name, name_en FROM employees WHERE id IN (?)`, [ids])
      : [];
    const fallback: { id: string; name: string }[] = ids.length
      ? await this.dataSource.query(`SELECT employee_id id, MAX(employee_name) name FROM sales_invoice_commissions WHERE employee_id IN (?) GROUP BY employee_id`, [ids])
      : [];
    const retMap = new Map(ret.map((r) => [r.id, num(r.net)]));
    const invMap = new Map(inv.map((r) => [r.id, r]));
    const rows = ids.map((id) => {
      const i = invMap.get(id);
      const invoiced = num(i?.net);
      const returns = retMap.get(id) ?? 0;
      const net = round2(invoiced - returns);
      const n = num(i?.n);
      const e = emp.find((x) => x.id === id);
      return {
        employeeId: id,
        name: e?.name ?? fallback.find((x) => x.id === id)?.name ?? '—',
        nameEn: e?.name_en ?? null,
        netSales: net,
        invoices: n,
        averageOrderValue: n ? round2(net / n) : null,
        returns: round2(returns),
      };
    });
    const uNet = round2(num(unassigned[0]?.net) - num(unassignedRet[0]?.net));
    const uN = num(unassigned[0]?.n);
    return {
      rows: rows.sort((a, b) => b.netSales - a.netSales),
      unassigned: { netSales: uNet, invoices: uN, averageOrderValue: uN ? round2(uNet / uN) : null, returns: round2(num(unassignedRet[0]?.net)) },
    };
  }

  // =========================================================
  // CUSTOMERS — top customers and behaviour segments
  // =========================================================
  async customers(q: SalesDashboardQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    const bi = branchWhere('si.branch_id', q.branchId, scope);
    const br = branchWhere('sr.branch_id', q.branchId, scope);
    const quick: { id: string }[] = await this.dataSource.query(`SELECT id FROM customers WHERE code = ?`, [QUICK_SALE_CUSTOMER_CODE]);
    const quickId = quick[0]?.id ?? null;

    const [inv, ret, activity]: [
      { id: string; n: string; net: string }[],
      { id: string; net: string }[],
      { id: string; first: string; lastBefore: string | null; last: string; inPeriod: string }[],
    ] = await Promise.all([
      this.dataSource.query(
        `SELECT si.customer_id id, COUNT(*) n, SUM(si.taxable_amount) net FROM sales_invoices si
          WHERE ${POSTED_INVOICE} AND si.invoice_date BETWEEN ? AND ?${bi.sql} GROUP BY si.customer_id`,
        [w.from, w.to, ...bi.params],
      ),
      this.dataSource.query(
        `SELECT sr.customer_id id, SUM(sr.taxable_amount) net FROM sales_returns sr
          WHERE ${POSTED_RETURN} AND sr.return_date BETWEEN ? AND ?${br.sql} GROUP BY sr.customer_id`,
        [w.from, w.to, ...br.params],
      ),
      this.dataSource.query(
        `SELECT si.customer_id id,
                DATE_FORMAT(MIN(si.invoice_date),'%Y-%m-%d') first,
                DATE_FORMAT(MAX(CASE WHEN si.invoice_date < ? THEN si.invoice_date END),'%Y-%m-%d') lastBefore,
                DATE_FORMAT(MAX(si.invoice_date),'%Y-%m-%d') last,
                SUM(CASE WHEN si.invoice_date >= ? THEN 1 ELSE 0 END) inPeriod
           FROM sales_invoices si
          WHERE ${POSTED_INVOICE} AND si.invoice_date <= ?${bi.sql}
          GROUP BY si.customer_id`,
        [w.from, w.from, w.to, ...bi.params],
      ),
    ]);

    const retMap = new Map(ret.map((r) => [r.id, num(r.net)]));
    const invMap = new Map(inv.map((r) => [r.id, r]));
    const ids = [...new Set([...inv.map((r) => r.id), ...ret.map((r) => r.id)])];
    const net = (id: string) => round2(num(invMap.get(id)?.net) - (retMap.get(id) ?? 0));
    const totalNet = ids.reduce((s, id) => s + net(id), 0);

    const registered = ids.filter((id) => id !== quickId);
    const high = highValueSet(registered.map((id) => ({ id, net: net(id) })));
    const segments = { new: [] as string[], returning: [] as string[], inactive: [] as string[] };
    const actMap = new Map(activity.map((a) => [a.id, a]));
    for (const a of activity) {
      if (a.id === quickId) continue;
      const s = customerSegment({ customerId: a.id, firstInvoiceDate: a.first, lastBeforePeriod: a.lastBefore, invoicesInPeriod: num(a.inPeriod) }, w.from, INACTIVE_LOOKBACK_DAYS);
      if (s) segments[s].push(a.id);
    }

    const top = registered.sort((a, b) => net(b) - net(a)).slice(0, 15);
    const inactiveIds = segments.inactive;
    const detailIds = [...new Set([...top, ...inactiveIds])];
    const [meta, balances] = await Promise.all([this.customerMeta(detailIds), this.customerBalances(detailIds, w.to, q.branchId, scope)]);
    const sumNet = (list: string[]) => round2(list.reduce((s, id) => s + net(id), 0));

    return {
      period: { from: w.from, to: w.to },
      criteria: { inactiveLookbackDays: INACTIVE_LOOKBACK_DAYS, highValueShare: 80 },
      summary: {
        buyers: registered.filter((id) => num(invMap.get(id)?.n) > 0).length,
        netSales: round2(totalNet),
        walkIn: quickId ? { invoices: num(invMap.get(quickId)?.n), netSales: net(quickId) } : { invoices: 0, netSales: 0 },
      },
      segments: [
        { segment: 'new', customers: segments.new.length, netSales: sumNet(segments.new), sharePct: pct(sumNet(segments.new), totalNet) },
        { segment: 'returning', customers: segments.returning.length, netSales: sumNet(segments.returning), sharePct: pct(sumNet(segments.returning), totalNet) },
        { segment: 'highValue', customers: high.size, netSales: sumNet([...high]), sharePct: pct(sumNet([...high]), totalNet) },
        { segment: 'inactive', customers: inactiveIds.length, netSales: 0, sharePct: null },
      ],
      top: top.map((id) => ({
        customerId: id,
        name: meta.get(id)?.name ?? '—',
        nameEn: meta.get(id)?.nameEn ?? null,
        netSales: net(id),
        invoices: num(invMap.get(id)?.n),
        sharePct: pct(net(id), totalNet),
        outstanding: balances.get(id) ?? 0,
        lastPurchase: actMap.get(id)?.last ?? null,
        isNew: segments.new.includes(id),
        isHighValue: high.has(id),
      })),
      inactive: inactiveIds
        .map((id) => ({
          customerId: id,
          name: meta.get(id)?.name ?? '—',
          nameEn: meta.get(id)?.nameEn ?? null,
          lastPurchase: actMap.get(id)?.lastBefore ?? null,
          outstanding: balances.get(id) ?? 0,
        }))
        .sort((a, b) => (a.lastPurchase ?? '') < (b.lastPurchase ?? '') ? 1 : -1)
        .slice(0, 15),
    };
  }

  // =========================================================
  // COLLECTIONS & RECEIVABLES
  // =========================================================
  async receivables(q: SalesDashboardQueryDto, scope: BranchScope) {
    const { window: w, side } = await this.liquidity.customerReceivables(q, scope);
    const [cur, prev] = await Promise.all([this.billed(w, q.branchId, scope), w.compare ? this.billed(w.compare, q.branchId, scope) : Promise.resolve(null)]);
    const s = side.summary;
    return {
      period: { from: w.from, to: w.to },
      compare: w.compare,
      agingDate: side.agingDate,
      summary: {
        billed: cur,
        previousBilled: prev,
        collected: s.settled,
        previousCollected: s.previousSettled,
        collectionRate: collectionRate(s.settled, cur),
        previousCollectionRate: prev == null || s.previousSettled == null ? null : collectionRate(s.previousSettled, prev),
        outstanding: s.total,
        previousOutstanding: s.previousTotal,
        openBalance: s.openBalance,
        creditBalances: s.creditBalances,
        overdue: s.overdue,
        notDue: s.notDue,
        overduePct: s.overduePct,
        customersWithBalance: s.partiesWithBalance,
        overdueCustomers: s.overdueParties,
        dueWindows: s.dueWindows,
      },
      aging: side.aging,
      trend: side.trend,
      topOverdue: side.parties.filter((p) => p.overdue > EPS).sort((a, b) => b.overdue - a.overdue).slice(0, 10),
      topBalances: side.parties.slice(0, 10),
    };
  }

  /** Billed to customers in a window: invoices incl. VAT − returns incl. VAT. */
  private async billed(win: Window, branchId: string | undefined, scope: BranchScope): Promise<number> {
    const bi = branchWhere('si.branch_id', branchId, scope);
    const br = branchWhere('sr.branch_id', branchId, scope);
    const [a, b]: [{ t: string }[], { t: string }[]] = await Promise.all([
      this.dataSource.query(`SELECT COALESCE(SUM(si.total_amount),0) t FROM sales_invoices si WHERE ${POSTED_INVOICE} AND si.invoice_date BETWEEN ? AND ?${bi.sql}`, [win.from, win.to, ...bi.params]),
      this.dataSource.query(`SELECT COALESCE(SUM(sr.total_amount),0) t FROM sales_returns sr WHERE ${POSTED_RETURN} AND sr.return_date BETWEEN ? AND ?${br.sql}`, [win.from, win.to, ...br.params]),
    ]);
    return round2(num(a[0]?.t) - num(b[0]?.t));
  }

  // =========================================================
  // RECENT ACTIVITY — paginated invoice list with FIFO paid / remaining
  // =========================================================
  async activity(q: SalesDashboardQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    const page = q.page ?? 1;
    const perPage = q.perPage ?? 10;
    const b = branchWhere('si.branch_id', q.branchId, scope);
    const where: string[] = ['si.deleted_at IS NULL', 'si.invoice_date BETWEEN ? AND ?'];
    const params: unknown[] = [w.from, w.to];
    if (q.status) {
      where.push('si.status = ?');
      params.push(q.status);
    }
    if (q.search?.trim()) {
      where.push('(si.invoice_number LIKE ? OR c.name LIKE ? OR si.walk_in_customer_name LIKE ?)');
      const s = `%${q.search.trim()}%`;
      params.push(s, s, s);
    }
    const whereSql = where.join(' AND ') + b.sql;
    params.push(...b.params);
    const sortCol: Record<string, string> = {
      invoiceDate: 'si.invoice_date',
      invoiceNumber: 'si.invoice_number',
      customerName: 'cname',
      totalAmount: 'si.total_amount',
      status: 'si.status',
    };
    const order = `${sortCol[q.sortField ?? 'invoiceDate']} ${q.sortOrder === 'asc' ? 'ASC' : 'DESC'}, si.invoice_date DESC, si.created_at DESC`;
    const from = `FROM sales_invoices si LEFT JOIN customers c ON c.id = si.customer_id LEFT JOIN branches br ON br.id = si.branch_id`;

    const [countRow, rows]: [
      { n: string }[],
      {
        id: string;
        num: string | null;
        d: string;
        cid: string;
        cname: string | null;
        wname: string | null;
        bname: string | null;
        total: string;
        returned: string;
        status: string;
        ds: string;
        pt: string;
        sp: string | null;
      }[],
    ] = await Promise.all([
      this.dataSource.query(`SELECT COUNT(*) n ${from} WHERE ${whereSql}`, params),
      this.dataSource.query(
        `SELECT si.id, si.invoice_number num, DATE_FORMAT(si.invoice_date,'%Y-%m-%d') d, si.customer_id cid,
                COALESCE(si.walk_in_customer_name, c.name) cname, si.walk_in_customer_name wname, br.name bname,
                si.total_amount total, si.status, si.delivery_status ds, si.payment_type pt,
                (SELECT COALESCE(SUM(sr.total_amount),0) FROM sales_returns sr
                  WHERE sr.sales_invoice_id = si.id AND sr.deleted_at IS NULL AND sr.status = 'posted') returned,
                (SELECT GROUP_CONCAT(DISTINCT sc.employee_name ORDER BY sc.line_number SEPARATOR '، ')
                   FROM sales_invoice_commissions sc WHERE sc.sales_invoice_id = si.id AND sc.deleted_at IS NULL) sp
           ${from} WHERE ${whereSql} ORDER BY ${order} LIMIT ? OFFSET ?`,
        [...params, perPage, (page - 1) * perPage],
      ),
    ]);

    // Paid / remaining of each posted invoice from its customer's FIFO position today.
    const posted = rows.filter((r) => r.status === 'posted');
    const positions = await this.liquidity.customerPositions([...new Set(posted.map((r) => r.cid))], businessToday());
    const open = new Map<string, number>();
    for (const p of positions.values()) for (const i of p.openItems) if (i.sourceType === 'sales_invoice' && i.sourceId) open.set(i.sourceId, (open.get(i.sourceId) ?? 0) + i.amount);

    const items = rows.map((r) => {
      const total = num(r.total);
      const settle = r.status === 'posted' ? invoiceSettlement(total, open.get(r.id) ?? 0, num(r.returned)) : null;
      return {
        id: r.id,
        invoiceNumber: r.num,
        invoiceDate: r.d,
        customerId: r.cid,
        customerName: r.cname ?? '—',
        walkIn: !!r.wname,
        branchName: r.bname,
        salespeople: r.sp,
        totalAmount: round2(total),
        paidAmount: settle?.paid ?? null,
        returnedAmount: settle?.returned ?? null,
        remainingAmount: settle?.remaining ?? null,
        status: r.status,
        deliveryStatus: r.ds,
        paymentType: r.pt,
      };
    });
    return paginate(items, num(countRow[0]?.n), page, perPage);
  }

  // =========================================================
  // HELPERS
  // =========================================================
  private async names(table: 'branches', ids: string[]): Promise<Map<string, string>> {
    if (!ids.length) return new Map();
    const rows: { id: string; name: string }[] = await this.dataSource.query(`SELECT id, name FROM ${table} WHERE id IN (?)`, [ids]);
    return new Map(rows.map((r) => [r.id, r.name]));
  }

  private async customerMeta(ids: string[]): Promise<Map<string, { name: string; nameEn: string | null }>> {
    if (!ids.length) return new Map();
    const rows: { id: string; name: string; name_en: string | null }[] = await this.dataSource.query(`SELECT id, name, name_en FROM customers WHERE id IN (?)`, [ids]);
    return new Map(rows.map((r) => [r.id, { name: r.name, nameEn: r.name_en }]));
  }

  /** Customer balances at `asOf` within the branch filter (same derivation as the receivables section). */
  private async customerBalances(ids: string[], asOf: string, branchId: string | undefined, scope: BranchScope): Promise<Map<string, number>> {
    if (!ids.length) return new Map();
    const bc = branchWhere(CUSTOMER_TXN_BRANCH, branchId, scope);
    const rows: { id: string; bal: string }[] = await this.dataSource.query(
      `SELECT t.customer_id id, SUM(t.debit - t.credit) bal ${CUSTOMER_TXN_FROM}
        WHERE t.deleted_at IS NULL AND t.transaction_date <= ? AND t.customer_id IN (?)${bc.sql}
        GROUP BY t.customer_id`,
      [asOf, ids, ...bc.params],
    );
    return new Map(rows.map((r) => [r.id, round2(num(r.bal))]));
  }
}
