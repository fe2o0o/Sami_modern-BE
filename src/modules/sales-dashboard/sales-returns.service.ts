import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { BranchScope } from '../../common/utils/branch-scope.util';
import { FinancialCenterLedgerService } from '../financial-center/financial-center-ledger.service';
import { changePct } from '../financial-center/financial-center-math';
import { QUICK_SALE_CUSTOMER_CODE } from '../sales-invoice/quick-sale.service';
import { SALES_RETURN_REASONS, SalesReturnReason } from '../sales-return/enums/sales-return.enum';
import { SalesDashboardQueryDto } from './dto/sales-dashboard-query.dto';
import {
  EPS,
  Grouping,
  HIGH_RETURN_RATE_PCT,
  MIN_SOLD_FOR_RETURN_RATE,
  RETURN_AGE_BUCKETS,
  ReturnAgeBucket,
  autoGrouping,
  groupKey,
  groupKeys,
  isHighReturnRate,
  pct,
  productReturnRate,
  returnAgeBucket,
  round2,
} from './sales-dashboard-math';
import { POSTED_INVOICE, POSTED_RETURN, branchWhere, num } from './sales-dashboard-sql';

type Window = { from: string; to: string };
type Kpi = { value: number | null; previous: number | null; changePct: number | null };

/** Rows of the product table (by value). */
const PRODUCT_ROWS = 10;
/** Rows of the customer table (by value). */
const CUSTOMER_ROWS = 10;
/** Return lines listed in the table (latest first). */
const LINE_ROWS = 500;

/**
 * Lost gross profit of a return line = the revenue it takes back minus the
 * cost it takes back — exactly the return's journal: revenue debited
 * (net_before_tax), COGS credited for what goes back into stock
 * (restocked_quantity × cost_at_post) and the invoice cost accrual released for
 * never-delivered manufacturing quantity.
 */
const LOST_PROFIT = `(ri.net_before_tax - ri.restocked_quantity * ri.cost_at_post - ri.cogs_accrual_released)`;

/**
 * Sales-returns section of the sales dashboard. Same rules as the rest of the
 * tab (and the purchase dashboard's returns):
 *  - returns = POSTED returns by return date (drafts and reversed ones excluded)
 *  - amounts are before VAT unless named "total" (incl. VAT — the money refunded / credited)
 *  - return rate = the period's returns ÷ the period's posted invoices (both before VAT)
 *  - product quantities are only compared within one product in one unit
 *  - reasons come from the return's «سبب المرتجع»; returns saved before the
 *    field existed (null) are reported as "unspecified"
 */
@Injectable()
export class SalesReturnsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly ledger: FinancialCenterLedgerService,
  ) {}

  async returns(q: SalesDashboardQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    const grouping: Grouping = q.grouping ?? autoGrouping(w.from, w.to);
    const [cur, prev, products, categories, customers, salespeople, branches, handling, reasons, lines] = await Promise.all([
      this.figures(w, q.branchId, scope),
      w.compare ? this.figures(w.compare, q.branchId, scope) : Promise.resolve(null),
      this.byProduct(w, q.branchId, scope),
      this.byCategory(w, q.branchId, scope),
      this.byCustomer(w, q.branchId, scope),
      this.bySalesperson(w, q.branchId, scope),
      this.byBranch(w, q.branchId, scope),
      this.handling(w, q.branchId, scope),
      this.byReason(w, q.branchId, scope),
      this.lines(w, q.branchId, scope),
    ]);

    const kpi = (c: number | null, p: number | null | undefined): Kpi => ({
      value: c,
      previous: p ?? null,
      changePct: c == null || p == null ? null : changePct(c, p),
    });

    // Trend: returns and return rate per bucket, the comparison aligned bucket by bucket.
    const fold = (win: Window, f: Figures) => {
      const keys = groupKeys(win.from, win.to, grouping);
      const m = new Map(keys.map((k) => [k, { value: 0, count: 0, invoiced: 0 }]));
      for (const r of f.days) {
        const e = m.get(groupKey(r.d, grouping));
        if (e) {
          e.value += num(r.val);
          e.count += num(r.n);
        }
      }
      for (const r of f.invoiceDays) {
        const e = m.get(groupKey(r.d, grouping));
        if (e) e.invoiced += num(r.val);
      }
      return keys.map((k) => {
        const e = m.get(k)!;
        return { bucket: k, value: round2(e.value), count: e.count, invoiced: round2(e.invoiced), returnRate: pct(e.value, e.invoiced) };
      });
    };
    const trendCur = fold(w, cur);
    const trendPrev = w.compare && prev ? fold(w.compare, prev) : null;

    const total = cur.value;
    const top = products.rows[0] ?? null;
    const flagged = products.rows.filter((p) => p.highReturnRate);

    return {
      period: { from: w.from, to: w.to },
      compare: w.compare,
      grouping,
      thresholds: { highReturnRatePct: HIGH_RETURN_RATE_PCT, minSoldQuantity: MIN_SOLD_FOR_RETURN_RATE },
      summary: {
        value: kpi(cur.value, prev?.value),
        count: kpi(cur.count, prev?.count),
        invoices: kpi(cur.invoices, prev?.invoices),
        /** Returns ÷ posted invoices of the same period (both before VAT). */
        returnRate: kpi(cur.rate, prev ? prev.rate : undefined),
        /** Revenue taken back − cost taken back (the gross profit the returns removed). */
        lostProfit: kpi(cur.lostProfit, prev?.lostProfit),
        commissionReturned: kpi(cur.commission, prev?.commission),
        /** Average days from the invoice to its return (per return). */
        averageDays: kpi(cur.averageDays, prev ? prev.averageDays : undefined),
        /** Refunded / credited to customers incl. VAT. */
        totalWithVat: cur.total,
        invoiced: cur.invoiced,
        customers: customers.customerCount,
        mostReturned: top ? { productId: top.productId, name: top.name, nameEn: top.nameEn, unitName: top.unitName, quantity: top.quantity, value: top.value } : null,
        highReturnRateProducts: flagged.length,
        withNotes: lines.withNotes,
        /** Returns with a reason picked (older returns have none). */
        withReason: reasons.filter((x) => x.reason !== 'unspecified').reduce((a, x) => a + x.count, 0),
        topReason: reasons.filter((x) => x.reason !== 'unspecified' && x.value > EPS).sort((a, b) => b.value - a.value)[0]?.reason ?? null,
      },
      trend: trendCur.map((t, i) => ({
        ...t,
        previousValue: trendPrev ? trendPrev[i]?.value ?? null : null,
        previousReturnRate: trendPrev ? trendPrev[i]?.returnRate ?? null : null,
        previousBucket: trendPrev?.[i]?.bucket ?? null,
      })),
      byProduct: products.rows.slice(0, PRODUCT_ROWS).map((p) => ({ ...p, sharePct: pct(p.value, total) })),
      /** Every returned product over the threshold (not only the top rows). */
      highReturnRate: flagged.map((p) => ({ ...p, sharePct: pct(p.value, total) })),
      byCategory: categories.map((c) => ({ ...c, sharePct: pct(c.value, total) })),
      byCustomer: customers.rows.slice(0, CUSTOMER_ROWS).map((c) => ({ ...c, sharePct: pct(c.value, total) })),
      walkIn: customers.walkIn,
      bySalesperson: salespeople.rows,
      unassigned: salespeople.unassigned,
      byBranch: branches.map((b) => ({ ...b, sharePct: pct(b.value, total) })),
      age: RETURN_AGE_BUCKETS.map((b) => ({ bucket: b, count: cur.age.get(b)?.count ?? 0, value: round2(cur.age.get(b)?.value ?? 0), sharePct: pct(cur.age.get(b)?.value ?? 0, total) })),
      handling,
      /** Every reason in a fixed order (zeros included), then "unspecified" when older returns exist. */
      byReason: reasons.map((x) => ({ ...x, sharePct: pct(x.value, total) })),
      lines: lines.rows,
      totalLines: lines.total,
    };
  }

  // =========================================================
  // PERIOD FIGURES (current + comparison window)
  // =========================================================
  private async figures(win: Window, branchId: string | undefined, scope: BranchScope) {
    const br = branchWhere('sr.branch_id', branchId, scope);
    const bi = branchWhere('si.branch_id', branchId, scope);
    const p = [win.from, win.to, ...br.params];
    const [days, invoiceDays, totals, ages, lost]: [
      { d: string; n: string; val: string }[],
      { d: string; val: string }[],
      { inv: string; total: string; comm: string }[],
      { dd: string | null; n: string; val: string }[],
      { lp: string | null }[],
    ] = await Promise.all([
      this.dataSource.query(
        `SELECT DATE_FORMAT(sr.return_date,'%Y-%m-%d') d, COUNT(*) n, SUM(sr.taxable_amount) val FROM sales_returns sr
          WHERE ${POSTED_RETURN} AND sr.return_date BETWEEN ? AND ?${br.sql} GROUP BY d`,
        p,
      ),
      this.dataSource.query(
        `SELECT DATE_FORMAT(si.invoice_date,'%Y-%m-%d') d, SUM(si.taxable_amount) val FROM sales_invoices si
          WHERE ${POSTED_INVOICE} AND si.invoice_date BETWEEN ? AND ?${bi.sql} GROUP BY d`,
        [win.from, win.to, ...bi.params],
      ),
      this.dataSource.query(
        `SELECT COUNT(DISTINCT sr.sales_invoice_id) inv, COALESCE(SUM(sr.total_amount),0) total, COALESCE(SUM(sr.commission_returned),0) comm
           FROM sales_returns sr WHERE ${POSTED_RETURN} AND sr.return_date BETWEEN ? AND ?${br.sql}`,
        p,
      ),
      this.dataSource.query(
        `SELECT DATEDIFF(sr.return_date, si.invoice_date) dd, COUNT(*) n, SUM(sr.taxable_amount) val
           FROM sales_returns sr LEFT JOIN sales_invoices si ON si.id = sr.sales_invoice_id
          WHERE ${POSTED_RETURN} AND sr.return_date BETWEEN ? AND ?${br.sql} GROUP BY dd`,
        p,
      ),
      this.dataSource.query(
        `SELECT SUM(${LOST_PROFIT}) lp FROM sales_return_items ri JOIN sales_returns sr ON sr.id = ri.sales_return_id
          WHERE ri.deleted_at IS NULL AND ${POSTED_RETURN} AND sr.return_date BETWEEN ? AND ?${br.sql}`,
        p,
      ),
    ]);
    const value = round2(days.reduce((s, r) => s + num(r.val), 0));
    const count = days.reduce((s, r) => s + num(r.n), 0);
    const invoiced = round2(invoiceDays.reduce((s, r) => s + num(r.val), 0));

    const age = new Map<ReturnAgeBucket, { count: number; value: number }>();
    let dayCount = 0;
    let daySum = 0;
    for (const r of ages) {
      if (r.dd == null) continue;
      const d = Math.max(0, num(r.dd));
      const n = num(r.n);
      const b = returnAgeBucket(d);
      const e = age.get(b) ?? { count: 0, value: 0 };
      e.count += n;
      e.value += num(r.val);
      age.set(b, e);
      dayCount += n;
      daySum += d * n;
    }

    return {
      value,
      count,
      invoiced,
      rate: pct(value, invoiced),
      invoices: num(totals[0]?.inv),
      total: round2(num(totals[0]?.total)),
      commission: round2(num(totals[0]?.comm)),
      lostProfit: round2(num(lost[0]?.lp)),
      averageDays: dayCount ? round2(daySum / dayCount) : null,
      age,
      days,
      invoiceDays,
    };
  }

  // =========================================================
  // BREAKDOWNS (current window)
  // =========================================================
  /** Returned products per (product, unit), with the quantity sold in the same period and unit. */
  private async byProduct(win: Window, branchId: string | undefined, scope: BranchScope) {
    const br = branchWhere('sr.branch_id', branchId, scope);
    const bi = branchWhere('si.branch_id', branchId, scope);
    const rows: { pid: string; uid: string | null; nm: string | null; nm_en: string | null; code: string | null; un: string | null; qty: string; val: string; lp: string; n: string }[] =
      await this.dataSource.query(
        `SELECT ri.product_id pid, ri.unit_id uid, MAX(COALESCE(p.name, ri.product_name)) nm, MAX(p.name_en) nm_en, MAX(COALESCE(p.code, ri.product_code)) code,
                MAX(ri.unit_name) un, SUM(ri.quantity) qty, SUM(ri.net_before_tax) val, SUM(${LOST_PROFIT}) lp, COUNT(DISTINCT sr.id) n
           FROM sales_return_items ri JOIN sales_returns sr ON sr.id = ri.sales_return_id
           LEFT JOIN products p ON p.id = ri.product_id
          WHERE ri.deleted_at IS NULL AND ${POSTED_RETURN} AND sr.return_date BETWEEN ? AND ?${br.sql}
          GROUP BY ri.product_id, ri.unit_id ORDER BY val DESC`,
        [win.from, win.to, ...br.params],
      );
    const ids = [...new Set(rows.map((r) => r.pid))];
    const sold: { pid: string; uid: string | null; qty: string; val: string }[] = ids.length
      ? await this.dataSource.query(
          `SELECT sii.product_id pid, sii.unit_id uid, SUM(sii.quantity) qty, SUM(sii.net_before_tax) val
             FROM sales_invoice_items sii JOIN sales_invoices si ON si.id = sii.sales_invoice_id
            WHERE sii.deleted_at IS NULL AND ${POSTED_INVOICE} AND si.invoice_date BETWEEN ? AND ?${bi.sql} AND sii.product_id IN (?)
            GROUP BY sii.product_id, sii.unit_id`,
          [win.from, win.to, ...bi.params, ids],
        )
      : [];
    const key = (pid: string, uid: string | null) => `${pid}|${uid ?? ''}`;
    const soldMap = new Map(sold.map((s) => [key(s.pid, s.uid), { qty: num(s.qty), val: num(s.val) }]));
    return {
      rows: rows.map((r) => {
        const quantity = round2(num(r.qty));
        const s = soldMap.get(key(r.pid, r.uid));
        const soldQuantity = round2(s?.qty ?? 0);
        return {
          productId: r.pid,
          unitId: r.uid,
          name: r.nm ?? '—',
          nameEn: r.nm_en,
          code: r.code,
          unitName: r.un,
          quantity,
          value: round2(num(r.val)),
          lostProfit: round2(num(r.lp)),
          returns: num(r.n),
          soldQuantity,
          soldValue: round2(s?.val ?? 0),
          /** Returned ÷ sold quantity of the period, same unit (null = not sold in the period). */
          returnRatePct: productReturnRate(quantity, soldQuantity),
          highReturnRate: isHighReturnRate(quantity, soldQuantity),
        };
      }),
    };
  }

  private async byCategory(win: Window, branchId: string | undefined, scope: BranchScope) {
    const br = branchWhere('sr.branch_id', branchId, scope);
    const rows: { id: string | null; nm: string | null; nm_en: string | null; val: string; n: string }[] = await this.dataSource.query(
      `SELECT p.category_id id, MAX(pc.name) nm, MAX(pc.name_en) nm_en, SUM(ri.net_before_tax) val, COUNT(DISTINCT sr.id) n
         FROM sales_return_items ri JOIN sales_returns sr ON sr.id = ri.sales_return_id
         LEFT JOIN products p ON p.id = ri.product_id
         LEFT JOIN product_categories pc ON pc.id = p.category_id
        WHERE ri.deleted_at IS NULL AND ${POSTED_RETURN} AND sr.return_date BETWEEN ? AND ?${br.sql}
        GROUP BY p.category_id ORDER BY val DESC`,
      [win.from, win.to, ...br.params],
    );
    return rows.map((r) => ({
      categoryId: r.id,
      name: r.id ? r.nm ?? '—' : 'بدون تصنيف',
      nameEn: r.id ? r.nm_en : null,
      value: round2(num(r.val)),
      returns: num(r.n),
    }));
  }

  /**
   * Customers by returned value, with what they were invoiced in the period.
   * The walk-in (quick-sale) customer is one shared account — reported apart.
   */
  private async byCustomer(win: Window, branchId: string | undefined, scope: BranchScope) {
    const br = branchWhere('sr.branch_id', branchId, scope);
    const bi = branchWhere('si.branch_id', branchId, scope);
    const quick: { id: string }[] = await this.dataSource.query(`SELECT id FROM customers WHERE code = ?`, [QUICK_SALE_CUSTOMER_CODE]);
    const quickId = quick[0]?.id ?? null;
    const rows: { id: string; nm: string | null; nm_en: string | null; code: string | null; n: string; inv: string; val: string }[] = await this.dataSource.query(
      `SELECT sr.customer_id id, MAX(c.name) nm, MAX(c.name_en) nm_en, MAX(c.code) code, COUNT(*) n, COUNT(DISTINCT sr.sales_invoice_id) inv, SUM(sr.taxable_amount) val
         FROM sales_returns sr LEFT JOIN customers c ON c.id = sr.customer_id
        WHERE ${POSTED_RETURN} AND sr.return_date BETWEEN ? AND ?${br.sql}
        GROUP BY sr.customer_id ORDER BY val DESC`,
      [win.from, win.to, ...br.params],
    );
    const ids = rows.map((r) => r.id);
    const invoiced: { id: string; val: string }[] = ids.length
      ? await this.dataSource.query(
          `SELECT si.customer_id id, SUM(si.taxable_amount) val FROM sales_invoices si
            WHERE ${POSTED_INVOICE} AND si.invoice_date BETWEEN ? AND ?${bi.sql} AND si.customer_id IN (?) GROUP BY si.customer_id`,
          [win.from, win.to, ...bi.params, ids],
        )
      : [];
    const invMap = new Map(invoiced.map((r) => [r.id, num(r.val)]));
    const view = (r: (typeof rows)[number]) => {
      const value = round2(num(r.val));
      const inv = round2(invMap.get(r.id) ?? 0);
      return { customerId: r.id, name: r.nm ?? '—', nameEn: r.nm_en, code: r.code, returns: num(r.n), invoices: num(r.inv), value, invoiced: inv, returnRate: pct(value, inv) };
    };
    const walk = quickId ? rows.find((r) => r.id === quickId) : undefined;
    return {
      customerCount: rows.filter((r) => r.id !== quickId).length,
      rows: rows.filter((r) => r.id !== quickId).map(view),
      walkIn: walk ? view(walk) : { customerId: quickId, name: '—', nameEn: null, code: QUICK_SALE_CUSTOMER_CODE, returns: 0, invoices: 0, value: 0, invoiced: round2(quickId ? invMap.get(quickId) ?? 0 : 0), returnRate: null },
    };
  }

  /**
   * Salespeople = the employees on the returned invoice's commission lines (as
   * the Sales tab's performance section — a shared invoice counts for each).
   * Commission returned = their rows in sales_return_commissions.
   */
  private async bySalesperson(win: Window, branchId: string | undefined, scope: BranchScope) {
    const br = branchWhere('sr.branch_id', branchId, scope);
    const bi = branchWhere('si.branch_id', branchId, scope);
    const pairs = `(SELECT DISTINCT sales_invoice_id, employee_id FROM sales_invoice_commissions WHERE deleted_at IS NULL)`;
    const p = [win.from, win.to, ...br.params];
    const [ret, inv, comm, unassigned]: [
      { id: string; n: string; val: string }[],
      { id: string; val: string }[],
      { id: string; amt: string }[],
      { n: string; val: string }[],
    ] = await Promise.all([
      this.dataSource.query(
        `SELECT c.employee_id id, COUNT(*) n, SUM(sr.taxable_amount) val
           FROM ${pairs} c JOIN sales_returns sr ON sr.sales_invoice_id = c.sales_invoice_id
          WHERE ${POSTED_RETURN} AND sr.return_date BETWEEN ? AND ?${br.sql} GROUP BY c.employee_id`,
        p,
      ),
      this.dataSource.query(
        `SELECT c.employee_id id, SUM(si.taxable_amount) val
           FROM ${pairs} c JOIN sales_invoices si ON si.id = c.sales_invoice_id
          WHERE ${POSTED_INVOICE} AND si.invoice_date BETWEEN ? AND ?${bi.sql} GROUP BY c.employee_id`,
        [win.from, win.to, ...bi.params],
      ),
      this.dataSource.query(
        `SELECT rc.employee_id id, SUM(rc.amount) amt
           FROM sales_return_commissions rc JOIN sales_returns sr ON sr.id = rc.sales_return_id
          WHERE rc.deleted_at IS NULL AND ${POSTED_RETURN} AND sr.return_date BETWEEN ? AND ?${br.sql} GROUP BY rc.employee_id`,
        p,
      ),
      this.dataSource.query(
        `SELECT COUNT(*) n, COALESCE(SUM(sr.taxable_amount),0) val FROM sales_returns sr
          WHERE ${POSTED_RETURN} AND sr.return_date BETWEEN ? AND ?${br.sql}
            AND NOT EXISTS (SELECT 1 FROM sales_invoice_commissions c WHERE c.sales_invoice_id = sr.sales_invoice_id AND c.deleted_at IS NULL)`,
        p,
      ),
    ]);
    const ids = [...new Set([...ret.map((r) => r.id), ...comm.map((r) => r.id)])];
    const [emp, fallback]: [{ id: string; name: string; name_en: string | null }[], { id: string; name: string | null }[]] = ids.length
      ? await Promise.all([
          this.dataSource.query(`SELECT id, name, name_en FROM employees WHERE id IN (?)`, [ids]),
          this.dataSource.query(`SELECT employee_id id, MAX(employee_name) name FROM sales_invoice_commissions WHERE employee_id IN (?) GROUP BY employee_id`, [ids]),
        ])
      : [[], []];
    const invMap = new Map(inv.map((r) => [r.id, num(r.val)]));
    const retMap = new Map(ret.map((r) => [r.id, r]));
    const commMap = new Map(comm.map((r) => [r.id, num(r.amt)]));
    const rows = ids
      .map((id) => {
        const value = round2(num(retMap.get(id)?.val));
        const invoiced = round2(invMap.get(id) ?? 0);
        const e = emp.find((x) => x.id === id);
        return {
          employeeId: id,
          name: e?.name ?? fallback.find((x) => x.id === id)?.name ?? '—',
          nameEn: e?.name_en ?? null,
          returns: num(retMap.get(id)?.n),
          value,
          invoiced,
          returnRate: pct(value, invoiced),
          commissionReturned: round2(commMap.get(id) ?? 0),
        };
      })
      .sort((a, b) => b.value - a.value);
    return { rows, unassigned: { returns: num(unassigned[0]?.n), value: round2(num(unassigned[0]?.val)) } };
  }

  private async byBranch(win: Window, branchId: string | undefined, scope: BranchScope) {
    const br = branchWhere('sr.branch_id', branchId, scope);
    const bi = branchWhere('si.branch_id', branchId, scope);
    const [ret, inv]: [{ b: string | null; nm: string | null; n: string; val: string }[], { b: string | null; val: string }[]] = await Promise.all([
      this.dataSource.query(
        `SELECT sr.branch_id b, MAX(bx.name) nm, COUNT(*) n, SUM(sr.taxable_amount) val
           FROM sales_returns sr LEFT JOIN branches bx ON bx.id = sr.branch_id
          WHERE ${POSTED_RETURN} AND sr.return_date BETWEEN ? AND ?${br.sql} GROUP BY sr.branch_id ORDER BY val DESC`,
        [win.from, win.to, ...br.params],
      ),
      this.dataSource.query(
        `SELECT si.branch_id b, SUM(si.taxable_amount) val FROM sales_invoices si
          WHERE ${POSTED_INVOICE} AND si.invoice_date BETWEEN ? AND ?${bi.sql} GROUP BY si.branch_id`,
        [win.from, win.to, ...bi.params],
      ),
    ]);
    const invMap = new Map(inv.map((r) => [r.b ?? '', num(r.val)]));
    return ret.map((r) => {
      const value = round2(num(r.val));
      const invoiced = round2(invMap.get(r.b ?? '') ?? 0);
      return { branchId: r.b, name: r.nm ?? '—', returns: num(r.n), value, invoiced, returnRate: pct(value, invoiced) };
    });
  }

  /**
   * How the returns were handled:
   *  - disposition (value before VAT): back into stock (restocked quantity),
   *    manufacturing closed before delivery (closed quantity), other (services,
   *    or manufacturing left to finish into stock);
   *  - manufacturing lines stopped / continued;
   *  - cash vs credit, quick sale vs regular invoice;
   *  - where cash refunds left (incl. VAT). Returns posted before the refund
   *    treasury / bank was stored name the treasury / bank on their GL account
   *    — or the account itself when several share it.
   */
  private async handling(win: Window, branchId: string | undefined, scope: BranchScope) {
    const br = branchWhere('sr.branch_id', branchId, scope);
    const p = [win.from, win.to, ...br.params];
    const where = `${POSTED_RETURN} AND sr.return_date BETWEEN ? AND ?${br.sql}`;
    const [disp, payment, kind, refunds]: [
      { stock: string | null; closed: string | null; total: string | null; stops: string | null; continues: string | null }[],
      { pt: string; n: string; val: string; total: string }[],
      { q: string | number | null; n: string; val: string }[],
      { tid: string | null; bid: string | null; acc: string | null; n: string; total: string }[],
    ] = await Promise.all([
      this.dataSource.query(
        `SELECT SUM(CASE WHEN ri.quantity > 0 THEN ri.net_before_tax * ri.restocked_quantity / ri.quantity ELSE 0 END) stock,
                SUM(CASE WHEN ri.quantity > 0 THEN ri.net_before_tax * ri.closed_quantity / ri.quantity ELSE 0 END) closed,
                SUM(ri.net_before_tax) total,
                SUM(CASE WHEN ri.manufacturing_action = 'stop' THEN 1 ELSE 0 END) stops,
                SUM(CASE WHEN ri.manufacturing_action = 'continue' THEN 1 ELSE 0 END) continues
           FROM sales_return_items ri JOIN sales_returns sr ON sr.id = ri.sales_return_id
          WHERE ri.deleted_at IS NULL AND ${where}`,
        p,
      ),
      this.dataSource.query(
        `SELECT sr.payment_type pt, COUNT(*) n, SUM(sr.taxable_amount) val, SUM(sr.total_amount) total FROM sales_returns sr WHERE ${where} GROUP BY sr.payment_type`,
        p,
      ),
      this.dataSource.query(
        `SELECT COALESCE(si.is_quick_sale, 0) q, COUNT(*) n, SUM(sr.taxable_amount) val
           FROM sales_returns sr LEFT JOIN sales_invoices si ON si.id = sr.sales_invoice_id WHERE ${where} GROUP BY q`,
        p,
      ),
      this.dataSource.query(
        `SELECT sr.treasury_id tid, sr.bank_account_id bid, sr.cash_account_id acc, COUNT(*) n, SUM(sr.total_amount) total
           FROM sales_returns sr WHERE ${where} AND sr.payment_type = 'cash'
          GROUP BY sr.treasury_id, sr.bank_account_id, sr.cash_account_id`,
        p,
      ),
    ]);

    const d = disp[0] ?? { stock: '0', closed: '0', total: '0', stops: '0', continues: '0' };
    const stock = round2(num(d.stock));
    const closed = round2(num(d.closed));
    const totalLines = round2(num(d.total));
    const other = round2(Math.max(totalLines - stock - closed, 0));

    const pay = (t: string) => payment.find((r) => r.pt === t);
    const quick = kind.filter((r) => num(r.q) === 1);
    const regular = kind.filter((r) => num(r.q) !== 1);
    const sumK = (rows: typeof kind, k: 'n' | 'val') => rows.reduce((s, r) => s + num(r[k]), 0);

    return {
      disposition: [
        { key: 'restocked', value: stock, sharePct: pct(stock, totalLines) },
        { key: 'closedManufacturing', value: closed, sharePct: pct(closed, totalLines) },
        { key: 'other', value: other, sharePct: pct(other, totalLines) },
      ].filter((x) => Math.abs(x.value) > EPS),
      manufacturing: { stopped: num(d.stops), continued: num(d.continues) },
      payment: (['cash', 'credit'] as const).map((t) => ({
        paymentType: t,
        count: num(pay(t)?.n),
        value: round2(num(pay(t)?.val)),
        totalWithVat: round2(num(pay(t)?.total)),
      })),
      saleKind: [
        { kind: 'quick' as const, count: sumK(quick, 'n'), value: round2(sumK(quick, 'val')) },
        { kind: 'regular' as const, count: sumK(regular, 'n'), value: round2(sumK(regular, 'val')) },
      ],
      refunds: await this.refundSources(refunds),
    };
  }

  private async refundSources(rows: { tid: string | null; bid: string | null; acc: string | null; n: string; total: string }[]) {
    if (!rows.length) return [];
    const tIds = [...new Set(rows.map((r) => r.tid).filter((x): x is string => !!x))];
    const bIds = [...new Set(rows.map((r) => r.bid).filter((x): x is string => !!x))];
    const accs = [...new Set(rows.filter((r) => !r.tid && !r.bid && r.acc).map((r) => r.acc!))];
    const [ts, bs, tByAcc, bByAcc, accNames]: [
      { id: string; name: string }[],
      { id: string; bank_name: string; account_name: string | null }[],
      { acc: string; id: string; name: string }[],
      { acc: string; id: string; bank_name: string; account_name: string | null }[],
      { id: string; ar: string; en: string | null }[],
    ] = await Promise.all([
      tIds.length ? this.dataSource.query(`SELECT id, name FROM treasuries WHERE id IN (?)`, [tIds]) : [],
      bIds.length ? this.dataSource.query(`SELECT id, bank_name, account_name FROM bank_accounts WHERE id IN (?)`, [bIds]) : [],
      accs.length ? this.dataSource.query(`SELECT account_id acc, id, name FROM treasuries WHERE account_id IN (?)`, [accs]) : [],
      accs.length ? this.dataSource.query(`SELECT account_id acc, id, bank_name, account_name FROM bank_accounts WHERE account_id IN (?)`, [accs]) : [],
      accs.length ? this.dataSource.query(`SELECT id, account_name_ar ar, account_name_en en FROM chart_of_accounts WHERE id IN (?)`, [accs]) : [],
    ]);
    const bankName = (b: { bank_name: string; account_name: string | null }) => (b.account_name ? `${b.bank_name} — ${b.account_name}` : b.bank_name);

    const out = new Map<string, { key: string; kind: 'treasury' | 'bank' | 'account'; id: string | null; name: string; count: number; totalWithVat: number }>();
    for (const r of rows) {
      let entry: { key: string; kind: 'treasury' | 'bank' | 'account'; id: string | null; name: string };
      if (r.tid) entry = { key: `t:${r.tid}`, kind: 'treasury', id: r.tid, name: ts.find((t) => t.id === r.tid)?.name ?? '—' };
      else if (r.bid) {
        const b = bs.find((x) => x.id === r.bid);
        entry = { key: `b:${r.bid}`, kind: 'bank', id: r.bid, name: b ? bankName(b) : '—' };
      } else {
        const t = tByAcc.filter((x) => x.acc === r.acc);
        const b = bByAcc.filter((x) => x.acc === r.acc);
        if (t.length === 1 && !b.length) entry = { key: `t:${t[0].id}`, kind: 'treasury', id: t[0].id, name: t[0].name };
        else if (b.length === 1 && !t.length) entry = { key: `b:${b[0].id}`, kind: 'bank', id: b[0].id, name: bankName(b[0]) };
        else entry = { key: `a:${r.acc ?? ''}`, kind: 'account', id: r.acc, name: accNames.find((a) => a.id === r.acc)?.ar ?? '—' };
      }
      const e = out.get(entry.key) ?? { ...entry, count: 0, totalWithVat: 0 };
      e.count += num(r.n);
      e.totalWithVat += num(r.total);
      out.set(entry.key, e);
    }
    const all = [...out.values()];
    const sum = all.reduce((s, e) => s + e.totalWithVat, 0);
    return all
      .map((e) => ({ kind: e.kind, id: e.id, name: e.name, count: e.count, totalWithVat: round2(e.totalWithVat), sharePct: pct(e.totalWithVat, sum) }))
      .sort((a, b) => b.totalWithVat - a.totalWithVat);
  }

  /** Returns per reason (count, value before VAT, lost profit); null reason → 'unspecified'. */
  private async byReason(win: Window, branchId: string | undefined, scope: BranchScope) {
    const br = branchWhere('sr.branch_id', branchId, scope);
    const p = [win.from, win.to, ...br.params];
    const [docs, lost]: [{ r: string | null; n: string; val: string }[], { r: string | null; lp: string }[]] = await Promise.all([
      this.dataSource.query(
        `SELECT sr.reason r, COUNT(*) n, SUM(sr.taxable_amount) val FROM sales_returns sr
          WHERE ${POSTED_RETURN} AND sr.return_date BETWEEN ? AND ?${br.sql} GROUP BY sr.reason`,
        p,
      ),
      this.dataSource.query(
        `SELECT sr.reason r, SUM(${LOST_PROFIT}) lp FROM sales_return_items ri JOIN sales_returns sr ON sr.id = ri.sales_return_id
          WHERE ri.deleted_at IS NULL AND ${POSTED_RETURN} AND sr.return_date BETWEEN ? AND ?${br.sql} GROUP BY sr.reason`,
        p,
      ),
    ]);
    type Key = SalesReturnReason | 'unspecified';
    const known = new Set<string>(SALES_RETURN_REASONS);
    const keyOf = (r: string | null): Key => (r && known.has(r) ? (r as SalesReturnReason) : 'unspecified');
    const acc = new Map<Key, { count: number; value: number; lostProfit: number }>();
    const get = (k: Key) => acc.get(k) ?? acc.set(k, { count: 0, value: 0, lostProfit: 0 }).get(k)!;
    for (const d of docs) {
      const e = get(keyOf(d.r));
      e.count += num(d.n);
      e.value += num(d.val);
    }
    for (const l of lost) get(keyOf(l.r)).lostProfit += num(l.lp);
    const keys: Key[] = [...SALES_RETURN_REASONS, ...(acc.has('unspecified') ? (['unspecified'] as const) : [])];
    return keys.map((k) => {
      const e = acc.get(k) ?? { count: 0, value: 0, lostProfit: 0 };
      return { reason: k, count: e.count, value: round2(e.value), lostProfit: round2(e.lostProfit) };
    });
  }

  /** Return lines of the window (latest first) for the returns table. */
  private async lines(win: Window, branchId: string | undefined, scope: BranchScope) {
    const br = branchWhere('sr.branch_id', branchId, scope);
    const where = `ri.deleted_at IS NULL AND ${POSTED_RETURN} AND sr.return_date BETWEEN ? AND ?${br.sql}`;
    const from = `FROM sales_return_items ri JOIN sales_returns sr ON sr.id = ri.sales_return_id
      LEFT JOIN products p ON p.id = ri.product_id
      LEFT JOIN customers c ON c.id = sr.customer_id
      LEFT JOIN sales_invoices si ON si.id = sr.sales_invoice_id`;
    const p = [win.from, win.to, ...br.params];
    const [count, notes, rows]: [
      { n: string }[],
      { n: string }[],
      {
        rid: string; rnum: string | null; d: string; cid: string; cname: string | null; cname_en: string | null; walk: string | null;
        iid: string | null; inum: string | null; idate: string | null; quick: string | number | null; pt: string; pid: string; nm: string | null; nm_en: string | null;
        un: string | null; qty: string; val: string; reason: string | null; notes: string | null;
      }[],
    ] = await Promise.all([
      this.dataSource.query(`SELECT COUNT(*) n ${from} WHERE ${where}`, p),
      this.dataSource.query(
        `SELECT COUNT(*) n FROM sales_returns sr WHERE ${POSTED_RETURN} AND sr.return_date BETWEEN ? AND ?${br.sql} AND TRIM(COALESCE(sr.notes,'')) <> ''`,
        p,
      ),
      this.dataSource.query(
        `SELECT sr.id rid, sr.return_number rnum, DATE_FORMAT(sr.return_date,'%Y-%m-%d') d, sr.customer_id cid, c.name cname, c.name_en cname_en,
                si.walk_in_customer_name walk, sr.sales_invoice_id iid, COALESCE(si.invoice_number, sr.invoice_number) inum,
                DATE_FORMAT(si.invoice_date,'%Y-%m-%d') idate, si.is_quick_sale quick, sr.payment_type pt,
                ri.product_id pid, COALESCE(p.name, ri.product_name) nm, p.name_en nm_en, ri.unit_name un,
                ri.quantity qty, ri.net_before_tax val, sr.reason, sr.notes
           ${from} WHERE ${where}
          ORDER BY sr.return_date DESC, sr.created_at DESC, ri.line_number LIMIT ${LINE_ROWS}`,
        p,
      ),
    ]);
    return {
      total: num(count[0]?.n),
      withNotes: num(notes[0]?.n),
      rows: rows.map((r) => ({
        returnId: r.rid,
        returnNumber: r.rnum,
        returnDate: r.d,
        customerId: r.cid,
        customerName: r.walk?.trim() || r.cname || '—',
        customerNameEn: r.walk?.trim() ? null : r.cname_en,
        walkIn: !!r.walk?.trim(),
        invoiceId: r.iid,
        invoiceNumber: r.inum,
        invoiceDate: r.idate,
        quickSale: num(r.quick) === 1,
        paymentType: r.pt,
        productId: r.pid,
        productName: r.nm ?? '—',
        productNameEn: r.nm_en,
        unitName: r.un,
        quantity: round2(num(r.qty)),
        value: round2(num(r.val)),
        reason: (r.reason as SalesReturnReason | null) ?? null,
        notes: r.notes?.trim() || null,
      })),
    };
  }
}

type Figures = Awaited<ReturnType<SalesReturnsService['figures']>>;
