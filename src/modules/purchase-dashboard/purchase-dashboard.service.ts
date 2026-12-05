import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { BranchScope } from '../../common/utils/branch-scope.util';
import { businessToday } from '../../common/utils/business-date.util';
import { paginate } from '../../common/utils/pagination.util';
import { FcWindow, FinancialCenterLedgerService } from '../financial-center/financial-center-ledger.service';
import { FinancialCenterLiquidityService } from '../financial-center/financial-center-liquidity.service';
import { Grouping, autoGrouping, groupKey, groupKeys, invoiceSettlement } from '../sales-dashboard/sales-dashboard-math';
import { PurchaseDashboardQueryDto } from './dto/purchase-dashboard-query.dto';
import {
  EPS,
  calendarWindows,
  compareValues,
  concentration,
  likeForLike,
  pct,
  purchaseTotals,
  round2,
  spendingSpikes,
  supplierPaymentStatus,
} from './purchase-dashboard-math';
import {
  IS_SUPPLIER_PAYMENT,
  POSTED_PURCHASE,
  POSTED_PURCHASE_RETURN,
  SUPPLIER_TXN_BRANCH,
  SUPPLIER_TXN_FROM,
  branchWhere,
  num,
} from './purchase-dashboard-sql';

type Window = { from: string; to: string };
interface DayRow {
  d: string;
  [k: string]: unknown;
}
type Days = { inv: DayRow[]; ret: DayRow[]; paid: DayRow[] };

/** Months of purchases looked at to judge an unusual month (the spike rule needs ≥ 6 earlier months). */
const SPIKE_LOOKBACK_MONTHS = 24;

/**
 * Purchase dashboard — server-side aggregates over the purchase documents and
 * the supplier subledger. Every figure follows the existing posting rules:
 *  - purchases = POSTED invoices by invoice date; returns = POSTED returns by return date
 *  - amounts are before VAT, after line discounts (taxable_amount — what stock /
 *    expense accounts receive) unless named "total" (incl. VAT, what the supplier is owed)
 *  - landed costs (مصاريف محمّلة) are paid to third parties: reported apart, not in purchases
 *  - payables / payments = supplier subledger, branch taken from the source document.
 *    Cash purchases never reach that ledger: they are counted as paid on the spot.
 * Reversed and cancelled invoices are excluded (a reversal flips the status).
 */
@Injectable()
export class PurchaseDashboardService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly ledger: FinancialCenterLedgerService,
    private readonly liquidity: FinancialCenterLiquidityService,
  ) {}

  // =========================================================
  // PERFORMANCE — KPIs, trend, calendar comparisons, breakdowns
  // =========================================================
  async performance(q: PurchaseDashboardQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    const grouping: Grouping = q.grouping ?? autoGrouping(w.from, w.to);
    // Month / quarter / year "to date" never run past today.
    const today = businessToday();
    const asOf = w.to < today ? w.to : today;
    const [cur, prev, calendar, monthly, categories, suppliers, branches, payment, statuses] = await Promise.all([
      this.periodFigures(w, q.branchId, scope),
      w.compare ? this.periodFigures(w.compare, q.branchId, scope) : Promise.resolve(null),
      this.calendar(asOf, q.branchId, scope),
      this.monthlySeries(asOf, q.branchId, scope),
      this.byCategory(w, q.branchId, scope),
      this.topSuppliers(w, q.branchId, scope),
      this.byBranch(w, q.branchId, scope),
      this.paymentTypes(w, q.branchId, scope),
      this.statuses(w, q.branchId, scope),
    ]);

    const ct = cur.totals;
    const pt = prev?.totals ?? null;
    const cmp = (c: number | null, p: number | null | undefined) => (c == null ? { value: null, previous: p ?? null, difference: null, changePct: null } : compareValues(c, p ?? null));
    const spikes = spendingSpikes(monthly);
    const last12 = monthly.slice(-12);
    return {
      period: { from: w.from, to: w.to },
      compare: w.compare,
      grouping,
      kpis: {
        grossPurchases: cmp(ct.gross, pt?.gross),
        netPurchases: cmp(ct.net, pt?.net),
        invoiceCount: cmp(ct.invoiceCount, pt?.invoiceCount),
        averageInvoice: cmp(ct.averageInvoice, pt?.averageInvoice),
        returns: cmp(ct.returns, pt?.returns),
        returnRate: cmp(ct.returnRate, pt?.returnRate),
        /** Supplier balances at the period end (incl. VAT and manufacturing fees) — what we still owe. */
        payables: cmp(cur.payables, prev?.payables),
        /** Paid to suppliers in the period: payment vouchers + cash purchases − cash refunds (incl. VAT). */
        paid: cmp(cur.paid, prev?.paid),
        /** VAT paid on posted purchases (input VAT), for reference. */
        vat: cmp(cur.vat, prev?.vat),
        /** Landed costs added to the period's invoices — paid to third parties, NOT in the purchase totals. */
        landedCosts: cmp(cur.landed, prev?.landed),
      },
      trend: this.trend(w, grouping, cur.days, prev?.days ?? null),
      calendar: { asOf, windows: calendar },
      spending: {
        months: last12.map((m) => ({ month: m.month, amount: m.amount })),
        /** Unusual months are only judged with ≥ 6 earlier months of purchases. */
        historyMonths: monthly.filter((m) => m.amount > EPS).length,
        spikes: spikes.filter((s) => last12.some((m) => m.month === s.month)),
        highest: [...last12].filter((m) => m.amount > EPS).sort((a, b) => b.amount - a.amount).slice(0, 3),
      },
      categories,
      suppliers,
      branches,
      paymentTypes: payment,
      statuses,
    };
  }

  /** Daily figures of one window + its totals. */
  private async periodFigures(win: Window, branchId: string | undefined, scope: BranchScope) {
    const bi = branchWhere('pi.branch_id', branchId, scope);
    const br = branchWhere('pr.branch_id', branchId, scope);
    const bs = branchWhere(SUPPLIER_TXN_BRANCH, branchId, scope);
    const [inv, ret, vouchers, bal, landed] = await Promise.all([
      this.dataSource.query(
        `SELECT DATE_FORMAT(pi.invoice_date,'%Y-%m-%d') d, COUNT(*) n, SUM(pi.taxable_amount) net, SUM(pi.vat_amount) vat,
                SUM(CASE WHEN pi.payment_type = 'cash' THEN pi.total_amount ELSE 0 END) cash
           FROM purchase_invoices pi
          WHERE ${POSTED_PURCHASE} AND pi.invoice_date BETWEEN ? AND ?${bi.sql}
          GROUP BY d`,
        [win.from, win.to, ...bi.params],
      ) as Promise<DayRow[]>,
      this.dataSource.query(
        `SELECT DATE_FORMAT(pr.return_date,'%Y-%m-%d') d, COUNT(*) n, SUM(pr.taxable_amount) net, SUM(pr.vat_amount) vat,
                SUM(CASE WHEN pr.payment_type = 'cash' THEN pr.total_amount ELSE 0 END) cash
           FROM purchase_returns pr
          WHERE ${POSTED_PURCHASE_RETURN} AND pr.return_date BETWEEN ? AND ?${br.sql}
          GROUP BY d`,
        [win.from, win.to, ...br.params],
      ) as Promise<DayRow[]>,
      this.dataSource.query(
        `SELECT DATE_FORMAT(t.transaction_date,'%Y-%m-%d') d, SUM(t.debit - t.credit) amt
           ${SUPPLIER_TXN_FROM}
          WHERE t.deleted_at IS NULL AND ${IS_SUPPLIER_PAYMENT} AND t.transaction_date BETWEEN ? AND ?${bs.sql}
          GROUP BY d`,
        [win.from, win.to, ...bs.params],
      ) as Promise<DayRow[]>,
      this.dataSource.query(
        `SELECT COALESCE(SUM(t.credit - t.debit),0) bal ${SUPPLIER_TXN_FROM}
          WHERE t.deleted_at IS NULL AND t.transaction_date <= ?${bs.sql}`,
        [win.to, ...bs.params],
      ) as Promise<{ bal: string }[]>,
      this.dataSource.query(
        `SELECT COALESCE(SUM(ii.landed_cost),0) amt FROM purchase_invoice_items ii JOIN purchase_invoices pi ON pi.id = ii.purchase_invoice_id
          WHERE ii.deleted_at IS NULL AND ${POSTED_PURCHASE} AND pi.invoice_date BETWEEN ? AND ?${bi.sql}`,
        [win.from, win.to, ...bi.params],
      ) as Promise<{ amt: string }[]>,
    ]);

    const sum = (rows: DayRow[], k: string) => rows.reduce((s, r) => s + num(r[k]), 0);
    // Paid per day = vouchers + cash purchases − cash refunds, so the trend and the KPI agree.
    const paidByDay = new Map<string, number>();
    const addPaid = (d: string, a: number) => paidByDay.set(d, (paidByDay.get(d) ?? 0) + a);
    for (const r of vouchers) addPaid(r.d, num(r.amt));
    for (const r of inv) addPaid(r.d, num(r.cash));
    for (const r of ret) addPaid(r.d, -num(r.cash));
    const paid: DayRow[] = [...paidByDay.entries()].map(([d, amt]) => ({ d, amt }));

    return {
      totals: purchaseTotals({ gross: sum(inv, 'net'), returns: sum(ret, 'net'), invoiceCount: sum(inv, 'n') }),
      returnCount: sum(ret, 'n'),
      vat: round2(sum(inv, 'vat') - sum(ret, 'vat')),
      paid: round2(sum(paid, 'amt')),
      payables: round2(num(bal[0]?.bal)),
      landed: round2(num(landed[0]?.amt)),
      days: { inv, ret, paid } as Days,
    };
  }

  /** Gross, returns, net, invoices, average and paid per bucket; the comparison window aligned bucket by bucket. */
  private trend(w: FcWindow, g: Grouping, cur: Days, prev: Days | null) {
    type Acc = { gross: number; returns: number; paid: number; invoices: number };
    const fold = (win: Window, days: Days) => {
      const keys = groupKeys(win.from, win.to, g);
      const map = new Map<string, Acc>(keys.map((k) => [k, { gross: 0, returns: 0, paid: 0, invoices: 0 }]));
      const add = (rows: DayRow[], f: (e: Acc, r: DayRow) => void) => {
        for (const r of rows) {
          const e = map.get(groupKey(r.d, g));
          if (e) f(e, r);
        }
      };
      add(days.inv, (e, r) => {
        e.gross += num(r.net);
        e.invoices += num(r.n);
      });
      add(days.ret, (e, r) => (e.returns += num(r.net)));
      add(days.paid, (e, r) => (e.paid += num(r.amt)));
      return keys.map((k) => {
        const e = map.get(k)!;
        return {
          bucket: k,
          gross: round2(e.gross),
          returns: round2(e.returns),
          net: round2(e.gross - e.returns),
          invoices: e.invoices,
          averageInvoice: e.invoices ? round2(e.gross / e.invoices) : null,
          paid: round2(e.paid),
        };
      });
    };
    const current = fold(w, cur);
    const previous = w.compare && prev ? fold(w.compare, prev) : null;
    return current.map((c, i) => ({ ...c, previousNet: previous ? previous[i]?.net ?? null : null, previousBucket: previous?.[i]?.bucket ?? null }));
  }

  /** Month / quarter / year to date at the period end vs the same days of the period before. */
  private async calendar(asOf: string, branchId: string | undefined, scope: BranchScope) {
    const wins = calendarWindows(asOf).map((c) => ({ key: c.key, ...likeForLike(c, asOf) }));
    const bi = branchWhere('pi.branch_id', branchId, scope);
    const br = branchWhere('pr.branch_id', branchId, scope);
    const ranges = wins.flatMap((x) => [x.current, x.previous]);
    // One pass per table: a conditional SUM per window (dates bound as parameters).
    const cols = (dateCol: string, amount: string, count: boolean) => {
      const sql: string[] = [];
      const params: string[] = [];
      ranges.forEach((r, i) => {
        sql.push(`SUM(CASE WHEN ${dateCol} BETWEEN ? AND ? THEN ${amount} ELSE 0 END) a${i}`);
        params.push(r.from, r.to);
        if (count) {
          sql.push(`SUM(CASE WHEN ${dateCol} BETWEEN ? AND ? THEN 1 ELSE 0 END) n${i}`);
          params.push(r.from, r.to);
        }
      });
      return { sql: sql.join(', '), params };
    };
    const minFrom = ranges.reduce((m, r) => (r.from < m ? r.from : m), asOf);
    const ic = cols('pi.invoice_date', 'pi.taxable_amount', true);
    const rc = cols('pr.return_date', 'pr.taxable_amount', false);
    const [inv, ret]: [Record<string, string>[], Record<string, string>[]] = await Promise.all([
      this.dataSource.query(
        `SELECT ${ic.sql} FROM purchase_invoices pi
          WHERE ${POSTED_PURCHASE} AND pi.invoice_date BETWEEN ? AND ?${bi.sql}`,
        [...ic.params, minFrom, asOf, ...bi.params],
      ),
      this.dataSource.query(
        `SELECT ${rc.sql} FROM purchase_returns pr
          WHERE ${POSTED_PURCHASE_RETURN} AND pr.return_date BETWEEN ? AND ?${br.sql}`,
        [...rc.params, minFrom, asOf, ...br.params],
      ),
    ]);
    const i0 = inv[0] ?? {};
    const r0 = ret[0] ?? {};
    const figures = (i: number) => purchaseTotals({ gross: num(i0[`a${i}`]), returns: num(r0[`a${i}`]), invoiceCount: num(i0[`n${i}`]) });
    return wins.map((x, k) => {
      const c = figures(k * 2);
      const p = figures(k * 2 + 1);
      return {
        key: x.key,
        current: x.current,
        previous: x.previous,
        complete: x.complete,
        net: compareValues(c.net, p.net),
        gross: compareValues(c.gross, p.gross),
        invoices: compareValues(c.invoiceCount, p.invoiceCount),
        averageInvoice: c.averageInvoice == null ? { value: null, previous: p.averageInvoice, difference: null, changePct: null } : compareValues(c.averageInvoice, p.averageInvoice),
      };
    });
  }

  /** Gross purchases per month over the spike look-back, oldest first (missing months = 0). */
  private async monthlySeries(asOf: string, branchId: string | undefined, scope: BranchScope) {
    const b = branchWhere('pi.branch_id', branchId, scope);
    const [y, m] = asOf.split('-').map(Number);
    const months: string[] = [];
    for (let i = SPIKE_LOOKBACK_MONTHS - 1; i >= 0; i--) {
      const d = new Date(Date.UTC(y, m - 1 - i, 1));
      months.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
    }
    const rows: { m: string; amt: string }[] = await this.dataSource.query(
      `SELECT DATE_FORMAT(pi.invoice_date,'%Y-%m') m, SUM(pi.taxable_amount) amt FROM purchase_invoices pi
        WHERE ${POSTED_PURCHASE} AND pi.invoice_date BETWEEN ? AND ?${b.sql} GROUP BY m`,
      [`${months[0]}-01`, asOf, ...b.params],
    );
    const map = new Map(rows.map((r) => [r.m, num(r.amt)]));
    return months.map((month) => ({ month, amount: round2(map.get(month) ?? 0) }));
  }

  /** Net purchases (lines − returned lines, before VAT) per product category, with the comparison period. */
  private async byCategory(w: FcWindow, branchId: string | undefined, scope: BranchScope) {
    const run = async (win: Window) => {
      const bi = branchWhere('pi.branch_id', branchId, scope);
      const br = branchWhere('pr.branch_id', branchId, scope);
      const [inv, ret]: [{ c: string | null; amt: string }[], { c: string | null; amt: string }[]] = await Promise.all([
        this.dataSource.query(
          `SELECT p.category_id c, SUM(ii.net_before_tax) amt
             FROM purchase_invoice_items ii JOIN purchase_invoices pi ON pi.id = ii.purchase_invoice_id
             LEFT JOIN products p ON p.id = ii.product_id
            WHERE ii.deleted_at IS NULL AND ${POSTED_PURCHASE} AND pi.invoice_date BETWEEN ? AND ?${bi.sql}
            GROUP BY p.category_id`,
          [win.from, win.to, ...bi.params],
        ),
        this.dataSource.query(
          `SELECT p.category_id c, SUM(ri.net_before_tax) amt
             FROM purchase_return_items ri JOIN purchase_returns pr ON pr.id = ri.purchase_return_id
             LEFT JOIN products p ON p.id = ri.product_id
            WHERE ri.deleted_at IS NULL AND ${POSTED_PURCHASE_RETURN} AND pr.return_date BETWEEN ? AND ?${br.sql}
            GROUP BY p.category_id`,
          [win.from, win.to, ...br.params],
        ),
      ]);
      const m = new Map<string, number>();
      for (const r of inv) m.set(r.c ?? '', (m.get(r.c ?? '') ?? 0) + num(r.amt));
      for (const r of ret) m.set(r.c ?? '', (m.get(r.c ?? '') ?? 0) - num(r.amt));
      return m;
    };
    const [cur, prev] = await Promise.all([run(w), w.compare ? run(w.compare) : Promise.resolve(null)]);
    const ids = [...new Set([...cur.keys(), ...(prev?.keys() ?? [])])];
    const names = await this.categoryNames(ids.filter(Boolean));
    const total = [...cur.values()].reduce((s, v) => s + v, 0);
    return ids
      .map((id) => {
        const net = round2(cur.get(id) ?? 0);
        const p = prev ? round2(prev.get(id) ?? 0) : null;
        return {
          categoryId: id || null,
          name: id ? names.get(id)?.name ?? '—' : 'بدون تصنيف',
          nameEn: id ? names.get(id)?.nameEn ?? null : null,
          net,
          sharePct: pct(net, total),
          previousNet: p,
          changePct: p == null ? null : compareValues(net, p).changePct,
        };
      })
      .filter((r) => Math.abs(r.net) > EPS || Math.abs(r.previousNet ?? 0) > EPS)
      .sort((a, b) => b.net - a.net);
  }

  /** Top 10 suppliers by net purchases + the rest as one slice. */
  private async topSuppliers(w: Window, branchId: string | undefined, scope: BranchScope) {
    const figures = await this.supplierFigures(w, branchId, scope);
    const rows = [...figures.values()].map((f) => ({ ...f, net: round2(f.gross - f.returns) })).sort((a, b) => b.net - a.net);
    const total = rows.reduce((s, r) => s + r.net, 0);
    const top = rows.slice(0, 10);
    const meta = await this.supplierMeta(top.map((r) => r.id));
    const rest = rows.slice(10);
    return {
      top: top.map((r) => ({ supplierId: r.id, name: meta.get(r.id)?.name ?? '—', nameEn: meta.get(r.id)?.nameEn ?? null, net: r.net, invoices: r.invoices, sharePct: pct(r.net, total) })),
      others: rest.length ? { suppliers: rest.length, net: round2(rest.reduce((s, r) => s + r.net, 0)), sharePct: pct(rest.reduce((s, r) => s + r.net, 0), total) } : null,
      concentration: concentration(rows.map((r) => r.net)),
    };
  }

  /** Net purchases per branch, with the comparison period. */
  private async byBranch(w: FcWindow, branchId: string | undefined, scope: BranchScope) {
    const run = async (win: Window) => {
      const bi = branchWhere('pi.branch_id', branchId, scope);
      const br = branchWhere('pr.branch_id', branchId, scope);
      const [inv, ret]: [{ b: string | null; n: string; net: string }[], { b: string | null; net: string }[]] = await Promise.all([
        this.dataSource.query(
          `SELECT pi.branch_id b, COUNT(*) n, SUM(pi.taxable_amount) net FROM purchase_invoices pi
            WHERE ${POSTED_PURCHASE} AND pi.invoice_date BETWEEN ? AND ?${bi.sql} GROUP BY pi.branch_id`,
          [win.from, win.to, ...bi.params],
        ),
        this.dataSource.query(
          `SELECT pr.branch_id b, SUM(pr.taxable_amount) net FROM purchase_returns pr
            WHERE ${POSTED_PURCHASE_RETURN} AND pr.return_date BETWEEN ? AND ?${br.sql} GROUP BY pr.branch_id`,
          [win.from, win.to, ...br.params],
        ),
      ]);
      const m = new Map<string, { invoices: number; gross: number; returns: number }>();
      for (const r of inv) m.set(r.b ?? '', { invoices: num(r.n), gross: num(r.net), returns: 0 });
      for (const r of ret) {
        const e = m.get(r.b ?? '') ?? { invoices: 0, gross: 0, returns: 0 };
        e.returns += num(r.net);
        m.set(r.b ?? '', e);
      }
      return m;
    };
    const [cur, prev] = await Promise.all([run(w), w.compare ? run(w.compare) : Promise.resolve(null)]);
    const ids = [...new Set([...cur.keys(), ...(prev?.keys() ?? [])])];
    const names = await this.branchNames(ids.filter(Boolean));
    const total = [...cur.values()].reduce((s, e) => s + e.gross - e.returns, 0);
    return ids
      .map((id) => {
        const c = cur.get(id) ?? { invoices: 0, gross: 0, returns: 0 };
        const p = prev?.get(id);
        const net = round2(c.gross - c.returns);
        const pNet = p ? round2(p.gross - p.returns) : prev ? 0 : null;
        return {
          branchId: id || null,
          branchName: id ? names.get(id) ?? '—' : 'بدون فرع',
          net,
          invoices: c.invoices,
          returns: round2(c.returns),
          sharePct: pct(net, total),
          previousNet: pNet,
          changePct: pNet == null ? null : compareValues(net, pNet).changePct,
        };
      })
      .sort((a, b) => b.net - a.net);
  }

  /** Posted invoices by payment type (cash on the spot vs on credit). Amounts incl. VAT. */
  private async paymentTypes(w: Window, branchId: string | undefined, scope: BranchScope) {
    const b = branchWhere('pi.branch_id', branchId, scope);
    const rows: { pt: string; n: string; total: string }[] = await this.dataSource.query(
      `SELECT pi.payment_type pt, COUNT(*) n, SUM(pi.total_amount) total FROM purchase_invoices pi
        WHERE ${POSTED_PURCHASE} AND pi.invoice_date BETWEEN ? AND ?${b.sql} GROUP BY pi.payment_type`,
      [w.from, w.to, ...b.params],
    );
    const total = rows.reduce((s, r) => s + num(r.total), 0);
    return ['credit', 'cash'].map((t) => {
      const r = rows.find((x) => x.pt === t);
      return { type: t, invoices: num(r?.n), amount: round2(num(r?.total)), sharePct: pct(num(r?.total), total) };
    });
  }

  /** Every invoice dated in the period by document status (drafts and reversals included — that is the point). */
  private async statuses(w: Window, branchId: string | undefined, scope: BranchScope) {
    const b = branchWhere('pi.branch_id', branchId, scope);
    const rows: { status: string; n: string; total: string }[] = await this.dataSource.query(
      `SELECT pi.status, COUNT(*) n, COALESCE(SUM(pi.total_amount),0) total FROM purchase_invoices pi
        WHERE pi.deleted_at IS NULL AND pi.invoice_date BETWEEN ? AND ?${b.sql} GROUP BY pi.status`,
      [w.from, w.to, ...b.params],
    );
    return ['posted', 'draft', 'reversed', 'cancelled'].map((s) => {
      const r = rows.find((x) => x.status === s);
      return { status: s, count: num(r?.n), amount: round2(num(r?.total)) };
    });
  }

  // =========================================================
  // SUPPLIERS — performance table, top suppliers, trend
  // =========================================================
  async suppliers(q: PurchaseDashboardQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    const grouping: Grouping = q.grouping ?? autoGrouping(w.from, w.to);
    const bs = branchWhere(SUPPLIER_TXN_BRANCH, q.branchId, scope);
    const bi = branchWhere('pi.branch_id', q.branchId, scope);
    const [cur, prev, balances, payables, last, active] = await Promise.all([
      this.supplierFigures(w, q.branchId, scope),
      w.compare ? this.supplierFigures(w.compare, q.branchId, scope) : Promise.resolve(null),
      this.dataSource.query(
        `SELECT t.supplier_id id, SUM(t.credit - t.debit) bal ${SUPPLIER_TXN_FROM}
          WHERE t.deleted_at IS NULL AND t.transaction_date <= ?${bs.sql} GROUP BY t.supplier_id`,
        [w.to, ...bs.params],
      ) as Promise<{ id: string; bal: string }[]>,
      this.liquidity.supplierPayables(q, scope),
      this.dataSource.query(
        `SELECT pi.supplier_id id, DATE_FORMAT(MAX(pi.invoice_date),'%Y-%m-%d') last FROM purchase_invoices pi
          WHERE ${POSTED_PURCHASE} AND pi.invoice_date <= ?${bi.sql} GROUP BY pi.supplier_id`,
        [w.to, ...bi.params],
      ) as Promise<{ id: string; last: string }[]>,
      this.dataSource.query(`SELECT COUNT(*) n FROM suppliers WHERE deleted_at IS NULL AND is_active = 1`) as Promise<{ n: string }[]>,
    ]);

    const balance = new Map(balances.map((r) => [r.id, round2(num(r.bal))]));
    const overdue = new Map(payables.side.parties.map((p) => [p.id, p.overdue]));
    const lastMap = new Map(last.map((r) => [r.id, r.last]));
    const ids = [...new Set([...cur.keys(), ...[...balance.entries()].filter(([, v]) => Math.abs(v) > EPS).map(([k]) => k)])];
    const meta = await this.supplierMeta(ids);
    const totalNet = [...cur.values()].reduce((s, f) => s + f.gross - f.returns, 0);
    const rows = ids
      .map((id) => {
        const f = cur.get(id) ?? { id, invoices: 0, gross: 0, returns: 0, returnCount: 0, paid: 0 };
        const net = round2(f.gross - f.returns);
        const p = prev?.get(id);
        const outstanding = balance.get(id) ?? 0;
        const od = overdue.get(id) ?? 0;
        return {
          supplierId: id,
          name: meta.get(id)?.name ?? '—',
          nameEn: meta.get(id)?.nameEn ?? null,
          code: meta.get(id)?.code ?? null,
          invoices: f.invoices,
          gross: round2(f.gross),
          returns: round2(f.returns),
          returnCount: f.returnCount,
          net,
          paid: round2(f.paid),
          outstanding,
          overdue: od,
          status: supplierPaymentStatus(outstanding, od),
          lastPurchase: lastMap.get(id) ?? null,
          sharePct: pct(net, totalNet),
          previousNet: prev ? round2((p?.gross ?? 0) - (p?.returns ?? 0)) : null,
        };
      })
      .sort((a, b) => b.net - a.net || b.outstanding - a.outstanding);

    const buyers = rows.filter((r) => r.invoices > 0);
    const prevBuyers = prev ? [...prev.values()].filter((f) => f.invoices > 0).length : null;
    const top = buyers[0] ?? null;
    const top5 = buyers.slice(0, 5).map((r) => r.supplierId);
    const trend = await this.supplierTrend(w, grouping, top5, q.branchId, scope);

    return {
      period: { from: w.from, to: w.to },
      compare: w.compare,
      grouping,
      summary: {
        activeSuppliers: num(active[0]?.n),
        purchasedFrom: compareValues(buyers.length, prevBuyers),
        topSupplier: top ? { supplierId: top.supplierId, name: top.name, nameEn: top.nameEn, net: top.net, sharePct: top.sharePct } : null,
        averagePerSupplier: buyers.length ? round2(totalNet / buyers.length) : null,
        netPurchases: round2(totalNet),
        payables: payables.side.summary.total,
        overdue: payables.side.summary.overdue,
        concentration: concentration(buyers.map((r) => r.net)),
      },
      trend: trend.map((t) => ({ ...t, series: t.series.map((s) => ({ ...s, name: meta.get(s.supplierId)?.name ?? '—', nameEn: meta.get(s.supplierId)?.nameEn ?? null })) })),
      rows: rows.slice(0, 200),
      totalRows: rows.length,
    };
  }

  /** Per supplier in a window: invoices, gross and returns (before VAT), paid (vouchers + cash purchases − cash refunds). */
  private async supplierFigures(win: Window, branchId: string | undefined, scope: BranchScope) {
    const bi = branchWhere('pi.branch_id', branchId, scope);
    const br = branchWhere('pr.branch_id', branchId, scope);
    const bs = branchWhere(SUPPLIER_TXN_BRANCH, branchId, scope);
    const [inv, ret, vouchers]: [
      { id: string; n: string; net: string; cash: string }[],
      { id: string; n: string; net: string; cash: string }[],
      { id: string; amt: string }[],
    ] = await Promise.all([
      this.dataSource.query(
        `SELECT pi.supplier_id id, COUNT(*) n, SUM(pi.taxable_amount) net, SUM(CASE WHEN pi.payment_type = 'cash' THEN pi.total_amount ELSE 0 END) cash
           FROM purchase_invoices pi WHERE ${POSTED_PURCHASE} AND pi.invoice_date BETWEEN ? AND ?${bi.sql} GROUP BY pi.supplier_id`,
        [win.from, win.to, ...bi.params],
      ),
      this.dataSource.query(
        `SELECT pr.supplier_id id, COUNT(*) n, SUM(pr.taxable_amount) net, SUM(CASE WHEN pr.payment_type = 'cash' THEN pr.total_amount ELSE 0 END) cash
           FROM purchase_returns pr WHERE ${POSTED_PURCHASE_RETURN} AND pr.return_date BETWEEN ? AND ?${br.sql} GROUP BY pr.supplier_id`,
        [win.from, win.to, ...br.params],
      ),
      this.dataSource.query(
        `SELECT t.supplier_id id, SUM(t.debit - t.credit) amt ${SUPPLIER_TXN_FROM}
          WHERE t.deleted_at IS NULL AND ${IS_SUPPLIER_PAYMENT} AND t.transaction_date BETWEEN ? AND ?${bs.sql} GROUP BY t.supplier_id`,
        [win.from, win.to, ...bs.params],
      ),
    ]);
    const m = new Map<string, { id: string; invoices: number; gross: number; returns: number; returnCount: number; paid: number }>();
    const get = (id: string) => {
      let e = m.get(id);
      if (!e) m.set(id, (e = { id, invoices: 0, gross: 0, returns: 0, returnCount: 0, paid: 0 }));
      return e;
    };
    for (const r of inv) {
      const e = get(r.id);
      e.invoices += num(r.n);
      e.gross += num(r.net);
      e.paid += num(r.cash);
    }
    for (const r of ret) {
      const e = get(r.id);
      e.returnCount += num(r.n);
      e.returns += num(r.net);
      e.paid -= num(r.cash);
    }
    for (const r of vouchers) get(r.id).paid += num(r.amt);
    return m;
  }

  /** Net purchases per bucket of the given suppliers (the top 5 of the period). */
  private async supplierTrend(w: Window, g: Grouping, ids: string[], branchId: string | undefined, scope: BranchScope) {
    const keys = groupKeys(w.from, w.to, g);
    if (!ids.length) return keys.map((bucket) => ({ bucket, series: [] as { supplierId: string; net: number }[] }));
    const bi = branchWhere('pi.branch_id', branchId, scope);
    const br = branchWhere('pr.branch_id', branchId, scope);
    const [inv, ret]: [{ id: string; d: string; amt: string }[], { id: string; d: string; amt: string }[]] = await Promise.all([
      this.dataSource.query(
        `SELECT pi.supplier_id id, DATE_FORMAT(pi.invoice_date,'%Y-%m-%d') d, SUM(pi.taxable_amount) amt FROM purchase_invoices pi
          WHERE ${POSTED_PURCHASE} AND pi.invoice_date BETWEEN ? AND ? AND pi.supplier_id IN (?)${bi.sql} GROUP BY id, d`,
        [w.from, w.to, ids, ...bi.params],
      ),
      this.dataSource.query(
        `SELECT pr.supplier_id id, DATE_FORMAT(pr.return_date,'%Y-%m-%d') d, SUM(pr.taxable_amount) amt FROM purchase_returns pr
          WHERE ${POSTED_PURCHASE_RETURN} AND pr.return_date BETWEEN ? AND ? AND pr.supplier_id IN (?)${br.sql} GROUP BY id, d`,
        [w.from, w.to, ids, ...br.params],
      ),
    ]);
    const cell = new Map<string, number>();
    const add = (id: string, d: string, a: number) => {
      const k = `${id}|${groupKey(d, g)}`;
      cell.set(k, (cell.get(k) ?? 0) + a);
    };
    for (const r of inv) add(r.id, r.d, num(r.amt));
    for (const r of ret) add(r.id, r.d, -num(r.amt));
    return keys.map((bucket) => ({ bucket, series: ids.map((id) => ({ supplierId: id, net: round2(cell.get(`${id}|${bucket}`) ?? 0) })) }));
  }

  // =========================================================
  // PAYMENTS & PAYABLES — supplier subledger (FIFO), aging
  // =========================================================
  async payables(q: PurchaseDashboardQueryDto, scope: BranchScope) {
    const { window: w, side } = await this.liquidity.supplierPayables(q, scope);
    const grouping: Grouping = q.grouping ?? autoGrouping(w.from, w.to);
    const bs = branchWhere(SUPPLIER_TXN_BRANCH, q.branchId, scope);
    const [cur, prev, composition, advances] = await Promise.all([
      this.periodFigures(w, q.branchId, scope),
      w.compare ? this.periodFigures(w.compare, q.branchId, scope) : Promise.resolve(null),
      this.dataSource.query(
        `SELECT CASE
                  WHEN t.type = 'opening_balance' OR t.source_type IN ('opening_balance','opening_balance_reversal') THEN 'opening'
                  WHEN t.type = 'manufacturing_fee' OR t.source_type = 'manufacturing' THEN 'manufacturing'
                  WHEN t.type = 'purchase_return' OR t.source_type = 'purchase_return' THEN 'returns'
                  WHEN ${IS_SUPPLIER_PAYMENT} THEN 'payments'
                  WHEN t.type = 'purchase_invoice' OR t.source_type = 'purchase_invoice' THEN 'purchases'
                  ELSE 'adjustments' END k,
                SUM(t.credit - t.debit) amt
           ${SUPPLIER_TXN_FROM}
          WHERE t.deleted_at IS NULL AND t.transaction_date <= ?${bs.sql}
          GROUP BY k`,
        [w.to, ...bs.params],
      ) as Promise<{ k: string; amt: string }[]>,
      this.dataSource.query(
        `SELECT t.supplier_id id, SUM(t.credit - t.debit) bal ${SUPPLIER_TXN_FROM}
          WHERE t.deleted_at IS NULL AND t.transaction_date <= ?${bs.sql}
          GROUP BY t.supplier_id HAVING bal < -0.004 ORDER BY bal LIMIT 20`,
        [w.to, ...bs.params],
      ) as Promise<{ id: string; bal: string }[]>,
    ]);

    const s = side.summary;
    const ids = [...new Set([...side.parties.map((p) => p.id), ...advances.map((a) => a.id)])];
    const meta = await this.supplierMeta(ids);
    const order = ['opening', 'purchases', 'manufacturing', 'returns', 'payments', 'adjustments'];
    const paymentsTrend = this.trend(w, grouping, cur.days, prev?.days ?? null).map((t) => ({ bucket: t.bucket, paid: t.paid, purchases: t.gross }));

    return {
      period: { from: w.from, to: w.to },
      compare: w.compare,
      grouping,
      agingDate: side.agingDate,
      summary: {
        outstanding: compareValues(s.total, s.previousTotal),
        openBalance: s.openBalance,
        advances: s.creditBalances,
        overdue: s.overdue,
        notDue: s.notDue,
        overduePct: s.overduePct,
        suppliersWithBalance: s.partiesWithBalance,
        overdueSuppliers: s.overdueParties,
        /** Paid in the period: vouchers + cash purchases − cash refunds (incl. VAT). */
        paid: compareValues(cur.paid, prev?.paid ?? null),
        /** The voucher part alone (what settled credit balances). */
        paidByVouchers: compareValues(s.settled, s.previousSettled),
        dueWindows: s.dueWindows,
        /** Suppliers with a balance but no payment terms: their bills count as due on the invoice date. */
        suppliersWithoutTerms: side.parties.filter((p) => p.paymentTerms == null || p.paymentTerms === 0).length,
      },
      aging: side.aging,
      balanceTrend: side.trend,
      paymentsTrend,
      /** How the balance at the period end is made up (credit − debit per movement family) — adds up to the outstanding total. */
      composition: order
        .map((k) => ({ source: k, amount: round2(num(composition.find((c) => c.k === k)?.amt)) }))
        .filter((c) => Math.abs(c.amount) > EPS),
      rows: side.parties.map((p) => ({
        supplierId: p.id,
        name: p.name,
        nameEn: meta.get(p.id)?.nameEn ?? null,
        code: p.code,
        paymentTerms: p.paymentTerms,
        charges: p.charges,
        payments: p.payments,
        returns: p.returns,
        outstanding: p.outstanding,
        overdue: p.overdue,
        aging: p.aging,
        oldestDueDate: p.oldestDueDate,
        daysOverdue: p.daysOverdue,
        nextDueDate: p.nextDueDate,
        nextDueAmount: p.nextDueAmount,
        status: supplierPaymentStatus(p.outstanding, p.overdue),
      })),
      advances: advances.map((a) => ({ supplierId: a.id, name: meta.get(a.id)?.name ?? '—', nameEn: meta.get(a.id)?.nameEn ?? null, amount: round2(-num(a.bal)) })),
    };
  }

  // =========================================================
  // RECENT TRANSACTIONS — paginated invoices with FIFO paid / outstanding
  // =========================================================
  async activity(q: PurchaseDashboardQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    const page = q.page ?? 1;
    const perPage = q.perPage ?? 10;
    const b = branchWhere('pi.branch_id', q.branchId, scope);
    const where: string[] = ['pi.deleted_at IS NULL', 'pi.invoice_date BETWEEN ? AND ?'];
    const params: unknown[] = [w.from, w.to];
    if (q.status) {
      where.push('pi.status = ?');
      params.push(q.status);
    }
    if (q.paymentType) {
      where.push('pi.payment_type = ?');
      params.push(q.paymentType);
    }
    if (q.supplierId) {
      where.push('pi.supplier_id = ?');
      params.push(q.supplierId);
    }
    if (q.search?.trim()) {
      where.push('(pi.invoice_number LIKE ? OR pi.supplier_invoice_number LIKE ? OR s.name LIKE ?)');
      const like = `%${q.search.trim()}%`;
      params.push(like, like, like);
    }
    const whereSql = where.join(' AND ') + b.sql;
    params.push(...b.params);
    const sortCol: Record<string, string> = {
      invoiceDate: 'pi.invoice_date',
      invoiceNumber: 'pi.invoice_number',
      supplierName: 's.name',
      totalAmount: 'pi.total_amount',
      status: 'pi.status',
    };
    const order = `${sortCol[q.sortField ?? 'invoiceDate']} ${q.sortOrder === 'asc' ? 'ASC' : 'DESC'}, pi.invoice_date DESC, pi.created_at DESC`;
    const from = `FROM purchase_invoices pi LEFT JOIN suppliers s ON s.id = pi.supplier_id LEFT JOIN branches br ON br.id = pi.branch_id`;

    const [countRow, rows]: [
      { n: string }[],
      { id: string; num: string | null; snum: string | null; d: string; sid: string; sname: string | null; sname_en: string | null; bname: string | null; total: string; returned: string; status: string; pt: string }[],
    ] = await Promise.all([
      this.dataSource.query(`SELECT COUNT(*) n ${from} WHERE ${whereSql}`, params),
      this.dataSource.query(
        `SELECT pi.id, pi.invoice_number num, pi.supplier_invoice_number snum, DATE_FORMAT(pi.invoice_date,'%Y-%m-%d') d, pi.supplier_id sid,
                s.name sname, s.name_en sname_en, br.name bname, pi.total_amount total, pi.status, pi.payment_type pt,
                (SELECT COALESCE(SUM(pr.total_amount),0) FROM purchase_returns pr
                  WHERE pr.purchase_invoice_id = pi.id AND pr.deleted_at IS NULL AND pr.status = 'posted') returned
           ${from} WHERE ${whereSql} ORDER BY ${order} LIMIT ? OFFSET ?`,
        [...params, perPage, (page - 1) * perPage],
      ),
    ]);

    // Credit invoices: paid / outstanding from the supplier's FIFO position today. Cash invoices are paid on posting.
    const credit = rows.filter((r) => r.status === 'posted' && r.pt === 'credit');
    const positions = await this.liquidity.partyPositions('supplier', [...new Set(credit.map((r) => r.sid))], businessToday());
    const open = new Map<string, { amount: number; dueDate: string | null; daysOverdue: number }>();
    for (const p of positions.values())
      for (const i of p.openItems)
        if (i.sourceType === 'purchase_invoice' && i.sourceId) {
          const e = open.get(i.sourceId) ?? { amount: 0, dueDate: null, daysOverdue: 0 };
          e.amount += i.amount;
          e.dueDate = e.dueDate && e.dueDate < i.dueDate ? e.dueDate : i.dueDate;
          e.daysOverdue = Math.max(e.daysOverdue, i.daysOverdue);
          open.set(i.sourceId, e);
        }

    const items = rows.map((r) => {
      const total = num(r.total);
      const posted = r.status === 'posted';
      const o = open.get(r.id);
      const settle = !posted ? null : r.pt === 'cash' ? invoiceSettlement(total, 0, num(r.returned)) : invoiceSettlement(total, o?.amount ?? 0, num(r.returned));
      const remaining = settle?.remaining ?? null;
      return {
        id: r.id,
        invoiceNumber: r.num,
        supplierInvoiceNumber: r.snum,
        invoiceDate: r.d,
        supplierId: r.sid,
        supplierName: r.sname ?? '—',
        supplierNameEn: r.sname_en,
        branchName: r.bname,
        totalAmount: round2(total),
        paidAmount: settle?.paid ?? null,
        returnedAmount: settle?.returned ?? null,
        remainingAmount: remaining,
        dueDate: remaining && remaining > EPS ? o?.dueDate ?? null : null,
        daysOverdue: remaining && remaining > EPS ? o?.daysOverdue ?? 0 : 0,
        status: r.status,
        paymentType: r.pt,
      };
    });
    return paginate(items, num(countRow[0]?.n), page, perPage);
  }

  // =========================================================
  // HELPERS
  // =========================================================
  private async branchNames(ids: string[]): Promise<Map<string, string>> {
    if (!ids.length) return new Map();
    const rows: { id: string; name: string }[] = await this.dataSource.query(`SELECT id, name FROM branches WHERE id IN (?)`, [ids]);
    return new Map(rows.map((r) => [r.id, r.name]));
  }

  private async categoryNames(ids: string[]): Promise<Map<string, { name: string; nameEn: string | null }>> {
    if (!ids.length) return new Map();
    const rows: { id: string; name: string; name_en: string | null }[] = await this.dataSource.query(`SELECT id, name, name_en FROM product_categories WHERE id IN (?)`, [ids]);
    return new Map(rows.map((r) => [r.id, { name: r.name, nameEn: r.name_en }]));
  }

  async supplierMeta(ids: string[]): Promise<Map<string, { name: string; nameEn: string | null; code: string | null }>> {
    if (!ids.length) return new Map();
    const rows: { id: string; name: string; name_en: string | null; code: string | null }[] = await this.dataSource.query(
      `SELECT id, name, name_en, code FROM suppliers WHERE id IN (?)`,
      [ids],
    );
    return new Map(rows.map((r) => [r.id, { name: r.name, nameEn: r.name_en, code: r.code }]));
  }
}
