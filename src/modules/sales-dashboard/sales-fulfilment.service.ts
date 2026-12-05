import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { BranchScope } from '../../common/utils/branch-scope.util';
import { businessToday } from '../../common/utils/business-date.util';
import { ProductIncomeQueryDto } from '../accounting-report/dto/product-income-query.dto';
import { ProductIncomeReportService, ProductIncomeRow } from '../accounting-report/product-income-report.service';
import { daysBetween } from '../financial-center/financial-center-math';
import { FinancialCenterLedgerService } from '../financial-center/financial-center-ledger.service';
import { SalesDashboardQueryDto } from './dto/sales-dashboard-query.dto';
import { EPS, expectedDate, isDelayed, pct, round2 } from './sales-dashboard-math';
import { POSTED_INVOICE, POSTED_RETURN, branchWhere, num } from './sales-dashboard-sql';

export type DeliveryState = 'pending' | 'partial' | 'delivered' | 'cancelled';

interface OrderRow {
  id: string;
  num: string | null;
  d: string;
  expected: string | null;
  promise: string | null;
  lastActual: string | null;
  status: string;
  progress: string;
  source: string;
  invoiceId: string | null;
  invoiceNumber: string | null;
  customerId: string;
  customerName: string | null;
  branchName: string | null;
  ordered: string;
  delivered: string;
}

/**
 * Products and fulfilment sections of the sales dashboard.
 * Products reuse the product income report (same revenue / cost rules as the
 * profit & loss report); deliveries read the delivery orders and their lines.
 */
@Injectable()
export class SalesFulfilmentService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly ledger: FinancialCenterLedgerService,
    private readonly productIncome: ProductIncomeReportService,
  ) {}

  // =========================================================
  // PRODUCTS — best sellers, profitability, categories, returns
  // =========================================================
  async products(q: SalesDashboardQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    const piq = Object.assign(new ProductIncomeQueryDto(), {
      preset: 'custom',
      from: w.from,
      to: w.to,
      branchId: q.branchId,
      page: 1,
      perPage: 5000,
      sortBy: 'netRevenue',
      sortOrder: 'desc',
    }) as ProductIncomeQueryDto;
    const bi = branchWhere('si.branch_id', q.branchId, scope);
    const br = branchWhere('sr.branch_id', q.branchId, scope);
    const [pi, invoiceCounts, recentReturns] = await Promise.all([
      this.productIncome.summary(piq, scope),
      this.dataSource.query(
        `SELECT sii.product_id id, COUNT(DISTINCT si.id) n
           FROM sales_invoice_items sii JOIN sales_invoices si ON si.id = sii.sales_invoice_id
          WHERE sii.deleted_at IS NULL AND ${POSTED_INVOICE} AND si.invoice_date BETWEEN ? AND ?${bi.sql}
          GROUP BY sii.product_id`,
        [w.from, w.to, ...bi.params],
      ) as Promise<{ id: string; n: string }[]>,
      this.dataSource.query(
        `SELECT sr.id, sr.return_number num, DATE_FORMAT(sr.return_date,'%Y-%m-%d') d, sr.sales_invoice_id invoiceId, sr.invoice_number invoiceNumber,
                sr.customer_id customerId, c.name customerName, sr.taxable_amount net, sr.total_amount total,
                (SELECT COUNT(*) FROM sales_return_items ri WHERE ri.sales_return_id = sr.id AND ri.deleted_at IS NULL) lineCount
           FROM sales_returns sr LEFT JOIN customers c ON c.id = sr.customer_id
          WHERE ${POSTED_RETURN} AND sr.return_date BETWEEN ? AND ?${br.sql}
          ORDER BY sr.return_date DESC, sr.created_at DESC LIMIT 10`,
        [w.from, w.to, ...br.params],
      ) as Promise<{ id: string; num: string | null; d: string; invoiceId: string | null; invoiceNumber: string | null; customerId: string; customerName: string | null; net: string; total: string; lineCount: string }[]>,
    ]);

    const counts = new Map(invoiceCounts.map((r) => [r.id, num(r.n)]));
    const rows = pi.products.items;
    const view = (r: ProductIncomeRow) => ({
      productId: r.productId,
      productName: r.productName,
      sku: r.sku,
      categoryName: r.categoryName,
      quantitySold: r.quantitySold,
      quantityReturned: r.quantityReturned,
      netQuantity: r.netQuantity,
      grossRevenue: r.grossRevenue,
      returns: r.returns,
      netRevenue: r.netRevenue,
      invoices: counts.get(r.productId) ?? 0,
      averageSellingPrice: r.averageSellingPrice,
      returnRatePct: r.returnRatePct,
      cogsAvailable: r.cogsAvailable,
      cogs: r.cogs,
      grossProfit: r.grossProfit,
      grossMargin: r.grossMargin,
    });

    const cats = new Map<string, { categoryId: string | null; categoryName: string | null; netRevenue: number; netQuantity: number; products: number }>();
    for (const r of rows) {
      const key = r.categoryId ?? '__none';
      const e = cats.get(key) ?? { categoryId: r.categoryId, categoryName: r.categoryName, netRevenue: 0, netQuantity: 0, products: 0 };
      e.netRevenue += r.netRevenue;
      e.netQuantity += r.netQuantity;
      e.products++;
      cats.set(key, e);
    }
    const totalNet = rows.reduce((s, r) => s + r.netRevenue, 0);
    const s = pi.summary;

    return {
      period: { from: w.from, to: w.to },
      summary: {
        productCount: s.productCount,
        quantitySold: s.quantitySold,
        quantityReturned: s.quantityReturned,
        netQuantity: s.netQuantity,
        grossRevenue: s.grossRevenue,
        returns: s.returns,
        netRevenue: s.netRevenue,
        returnRatePct: pct(s.quantityReturned, s.quantitySold),
        cogsAvailable: s.cogsAvailable,
        cogs: s.cogs,
        grossProfit: s.grossProfit,
        grossMargin: s.grossMargin,
        /** Share of net revenue whose cost is known — profit figures cover only that share. */
        cogsCoveragePct: s.cogsCoveragePct,
      },
      /** Top 100 by net revenue; the page re-sorts by quantity. */
      products: rows.filter((r) => Math.abs(r.netRevenue) > EPS || r.quantitySold > 0).slice(0, 100).map(view),
      profitable: rows
        .filter((r) => r.cogsAvailable && r.grossProfit != null && r.netRevenue > EPS)
        .sort((a, b) => (b.grossProfit ?? 0) - (a.grossProfit ?? 0))
        .slice(0, 15)
        .map(view),
      categories: [...cats.values()]
        .map((c) => ({ ...c, netRevenue: round2(c.netRevenue), netQuantity: round2(c.netQuantity), sharePct: pct(c.netRevenue, totalNet) }))
        .filter((c) => Math.abs(c.netRevenue) > EPS || c.netQuantity !== 0)
        .sort((a, b) => b.netRevenue - a.netRevenue),
      returnedProducts: rows
        .filter((r) => r.quantityReturned > 0)
        .sort((a, b) => b.returns - a.returns)
        .slice(0, 15)
        .map(view),
      recentReturns: recentReturns.map((r) => ({
        id: r.id,
        returnNumber: r.num,
        returnDate: r.d,
        invoiceId: r.invoiceId,
        invoiceNumber: r.invoiceNumber,
        customerId: r.customerId,
        customerName: r.customerName ?? '—',
        netAmount: round2(num(r.net)),
        totalAmount: round2(num(r.total)),
        lines: num(r.lineCount),
      })),
    };
  }

  // =========================================================
  // DELIVERIES — fulfilment of the period's delivery orders
  // =========================================================
  /**
   * Orders = delivery orders dated in the period (an invoice's order carries
   * the invoice date), reversed ones excluded. The open/delayed table also
   * lists orders from before the period that are still open (the backlog).
   *  delivered → posted, or every line confirmed
   *  partial   → some quantity confirmed
   *  pending   → nothing confirmed yet
   *  cancelled → closed by a sales return before delivery
   * Expected date = the date set on the order, else the earliest promised
   * line date on its invoice. Delayed = still open and past that date.
   */
  async deliveries(q: SalesDashboardQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    const today = businessToday();
    const b = branchWhere('sd.branch_id', q.branchId, scope);
    const select = `
      SELECT sd.id, sd.delivery_number num, DATE_FORMAT(sd.delivery_date,'%Y-%m-%d') d,
             DATE_FORMAT(sd.expected_delivery_date,'%Y-%m-%d') expected,
             DATE_FORMAT(MIN(sii.delivery_date),'%Y-%m-%d') promise,
             DATE_FORMAT(MAX(di.actual_delivery_date),'%Y-%m-%d') lastActual,
             sd.status, sd.delivery_progress progress, sd.source, sd.sales_invoice_id invoiceId, sd.invoice_number invoiceNumber,
             sd.customer_id customerId, COALESCE(si.walk_in_customer_name, c.name) customerName, br.name branchName,
             COALESCE(SUM(COALESCE(di.ordered_quantity, di.quantity)),0) ordered, COALESCE(SUM(di.delivered_quantity),0) delivered
        FROM sales_deliveries sd
        LEFT JOIN sales_delivery_items di ON di.sales_delivery_id = sd.id AND di.deleted_at IS NULL
        LEFT JOIN sales_invoice_items sii ON sii.id = di.sales_invoice_item_id
        LEFT JOIN sales_invoices si ON si.id = sd.sales_invoice_id
        LEFT JOIN customers c ON c.id = sd.customer_id
        LEFT JOIN branches br ON br.id = sd.branch_id`;
    const [period, backlog]: [OrderRow[], OrderRow[]] = await Promise.all([
      this.dataSource.query(
        `${select} WHERE sd.deleted_at IS NULL AND sd.status <> 'reversed' AND sd.delivery_date BETWEEN ? AND ?${b.sql} GROUP BY sd.id`,
        [w.from, w.to, ...b.params],
      ),
      this.dataSource.query(
        `${select} WHERE sd.deleted_at IS NULL AND sd.status = 'draft' AND sd.delivery_progress IN ('pending','partial') AND sd.delivery_date < ?${b.sql} GROUP BY sd.id`,
        [w.from, ...b.params],
      ),
    ]);

    const classify = (r: OrderRow) => {
      const state: DeliveryState =
        r.progress === 'cancelled' ? 'cancelled' : r.status === 'posted' || r.progress === 'delivered' ? 'delivered' : r.progress === 'partial' ? 'partial' : 'pending';
      const open = state === 'pending' || state === 'partial';
      const exp = expectedDate(r.expected, r.promise);
      return { r, state, open, expected: exp, delayed: isDelayed(open, exp, today) };
    };
    const orders = period.map(classify);
    const count = (f: (o: ReturnType<typeof classify>) => boolean) => orders.filter(f).length;

    // Duration: order date → last confirmed line, for invoice orders fully delivered with confirmation dates.
    const timed = orders.filter((o) => o.state === 'delivered' && o.r.source === 'invoice' && o.r.lastActual);
    const durations = timed.map((o) => Math.max(0, daysBetween(o.r.d, o.r.lastActual!)));
    const withExpected = timed.filter((o) => o.expected);
    const onTime = withExpected.filter((o) => o.r.lastActual! <= o.expected!).length;

    const total = orders.length;
    const cancelled = count((o) => o.state === 'cancelled');
    const delivered = count((o) => o.state === 'delivered');
    const open = [...orders.filter((o) => o.open), ...backlog.map(classify)];

    return {
      period: { from: w.from, to: w.to },
      today,
      summary: {
        total,
        pending: count((o) => o.state === 'pending'),
        partial: count((o) => o.state === 'partial'),
        delivered,
        cancelled,
        delayed: count((o) => o.delayed),
        withoutExpectedDate: count((o) => o.open && !o.expected),
        /** Delivered ÷ orders that can still be delivered (cancelled excluded). */
        completionRate: pct(delivered, total - cancelled),
        averageDays: durations.length ? round2(durations.reduce((s, d) => s + d, 0) / durations.length) : null,
        timedOrders: durations.length,
        onTimeRate: pct(onTime, withExpected.length),
        backlog: backlog.length,
        backlogDelayed: backlog.map(classify).filter((o) => o.delayed).length,
      },
      states: (['pending', 'partial', 'delivered', 'cancelled'] as DeliveryState[]).map((s) => ({ state: s, count: count((o) => o.state === s) })),
      open: open
        .sort((a, b) => Number(b.delayed) - Number(a.delayed) || (a.expected ?? '9999').localeCompare(b.expected ?? '9999') || a.r.d.localeCompare(b.r.d))
        .slice(0, 50)
        .map((o) => ({
          id: o.r.id,
          deliveryNumber: o.r.num,
          orderDate: o.r.d,
          expectedDate: o.expected,
          expectedFromOrder: !!o.r.expected,
          daysLate: o.delayed ? daysBetween(o.expected!, today) : 0,
          state: o.state,
          delayed: o.delayed,
          invoiceId: o.r.invoiceId,
          invoiceNumber: o.r.invoiceNumber,
          customerId: o.r.customerId,
          customerName: o.r.customerName ?? '—',
          branchName: o.r.branchName,
          orderedQuantity: round2(num(o.r.ordered)),
          deliveredQuantity: round2(num(o.r.delivered)),
          inPeriod: o.r.d >= w.from,
        })),
    };
  }
}
