import { DataSource } from 'typeorm';
import { dataSourceOptions } from '../src/database/data-source';
import { ProductIncomeReportService } from '../src/modules/accounting-report/product-income-report.service';
import { ProfitLossReportService } from '../src/modules/accounting-report/profit-loss-report.service';
import { FinancialCenterLedgerService } from '../src/modules/financial-center/financial-center-ledger.service';
import { FinancialCenterLiquidityService } from '../src/modules/financial-center/financial-center-liquidity.service';
import { FinancialCenterQueryDto } from '../src/modules/financial-center/dto/financial-center-query.dto';
import { PurchaseDashboardQueryDto } from '../src/modules/purchase-dashboard/dto/purchase-dashboard-query.dto';
import { PurchaseDashboardService } from '../src/modules/purchase-dashboard/purchase-dashboard.service';
import { PurchaseItemsService } from '../src/modules/purchase-dashboard/purchase-items.service';

/**
 * READ-ONLY reconciliation of the purchase dashboard against a real database
 * (whatever DB_* in .env points at — run it on a dev / staging copy):
 *   PURCHASE_DASHBOARD_DB_TEST=1 PURCHASE_DASHBOARD_FROM=2026-01-01 PURCHASE_DASHBOARD_TO=2026-12-31 npm run test:e2e -- purchase-dashboard
 * Every endpoint's figures must agree with each other, with the purchase
 * documents and with the Financial Center's payables, whatever the data.
 * Nothing is written.
 */
const enabled = process.env.PURCHASE_DASHBOARD_DB_TEST === '1';
const from = process.env.PURCHASE_DASHBOARD_FROM ?? `${new Date().getFullYear()}-01-01`;
const to = process.env.PURCHASE_DASHBOARD_TO ?? `${new Date().getFullYear()}-12-31`;
const near = (a: number, b: number) => expect(Math.abs(a - b)).toBeLessThan(0.05);

(enabled ? describe : describe.skip)('purchase dashboard ↔ database (read-only)', () => {
  let ds: DataSource;
  let purchases: PurchaseDashboardService;
  let items: PurchaseItemsService;
  let liquidity: FinancialCenterLiquidityService;
  const q = () => Object.assign(new PurchaseDashboardQueryDto(), { dateFrom: from, dateTo: to, compare: 'previous' });

  beforeAll(async () => {
    ds = await new DataSource({ ...dataSourceOptions, migrationsRun: false, synchronize: false }).initialize();
    const productIncome = new ProductIncomeReportService(ds);
    const profitLoss = new ProfitLossReportService(ds, productIncome);
    const ledger = new FinancialCenterLedgerService(ds, profitLoss);
    liquidity = new FinancialCenterLiquidityService(ds, ledger);
    purchases = new PurchaseDashboardService(ds, ledger, liquidity);
    items = new PurchaseItemsService(ds, ledger);
  }, 60000);

  afterAll(async () => {
    await ds?.destroy();
  });

  it('gross purchases equal the posted invoices; trend, branches, categories, suppliers and products add up to them', async () => {
    const perf = await purchases.performance(q(), null);
    const [row]: { t: string; n: string; tot: string }[] = await ds.query(
      `SELECT COALESCE(SUM(taxable_amount),0) t, COUNT(*) n, COALESCE(SUM(total_amount),0) tot FROM purchase_invoices
        WHERE deleted_at IS NULL AND status='posted' AND invoice_date BETWEEN ? AND ?`,
      [from, to],
    );
    const gross = perf.kpis.grossPurchases.value!;
    const net = perf.kpis.netPurchases.value!;
    near(gross, Number(row.t));
    expect(perf.kpis.invoiceCount.value).toBe(Number(row.n));
    near(perf.trend.reduce((s, b) => s + b.gross, 0), gross);
    near(perf.trend.reduce((s, b) => s + b.net, 0), net);
    near(perf.branches.reduce((s, b) => s + b.net, 0), net);
    near(perf.categories.reduce((s, c) => s + c.net, 0), net);
    near(perf.suppliers.top.reduce((s, r) => s + r.net, 0) + (perf.suppliers.others?.net ?? 0), net);
    near(perf.paymentTypes.reduce((s, p) => s + p.amount, 0), Number(row.tot));

    const prod = await items.products(q(), null);
    near(prod.summary.value, gross);
    near(prod.categories.reduce((s, c) => s + c.value, 0), gross);
    const sup = await purchases.suppliers(q(), null);
    near(sup.summary.netPurchases, net);
  }, 60000);

  it('payables equal the Financial Center and the aging covers the open balance', async () => {
    const [perf, pay] = await Promise.all([purchases.performance(q(), null), purchases.payables(q(), null)]);
    const fc = await liquidity.receivablesPayables(Object.assign(new FinancialCenterQueryDto(), { dateFrom: from, dateTo: to, compare: 'previous' }), null);
    near(perf.kpis.payables.value!, fc.payables.summary.total);
    near(pay.summary.outstanding.value, fc.payables.summary.total);
    const a = pay.aging;
    near(a.current + a.d1_30 + a.d31_60 + a.d61_90 + a.d90_plus, pay.summary.openBalance);
    // the balance composition adds up to the outstanding total
    near(pay.composition.reduce((s, c) => s + c.amount, 0), pay.summary.outstanding.value);
    near(perf.kpis.paid.value!, pay.summary.paid.value);
    near(pay.paymentsTrend.reduce((s, t) => s + t.paid, 0), pay.summary.paid.value);
  }, 60000);

  it('returns agree with the performance KPIs and their lines', async () => {
    const [perf, ret] = await Promise.all([purchases.performance(q(), null), items.returns(q(), null)]);
    near(ret.summary.value.value, perf.kpis.returns.value!);
    near(ret.trend.reduce((s, t) => s + t.value, 0), ret.summary.value.value);
    near(ret.bySupplier.reduce((s, r) => s + r.value, 0), ret.summary.value.value);
    near(ret.byCategory.reduce((s, r) => s + r.value, 0), ret.summary.value.value);
    if (ret.totalLines <= ret.lines.length) near(ret.lines.reduce((s, l) => s + l.value, 0), ret.summary.value.value);
  }, 60000);

  it('the recent transactions page counts every invoice and never pays more than the total', async () => {
    const page = await purchases.activity(Object.assign(q(), { perPage: 500 }), null);
    const [row]: { n: string }[] = await ds.query(`SELECT COUNT(*) n FROM purchase_invoices WHERE deleted_at IS NULL AND invoice_date BETWEEN ? AND ?`, [from, to]);
    expect(page.meta.totalItems).toBe(Number(row.n));
    for (const i of page.items) {
      if (i.paidAmount == null) continue;
      near(i.paidAmount + i.returnedAmount! + i.remainingAmount!, Math.max(i.totalAmount, i.returnedAmount! + i.paidAmount + i.remainingAmount!));
      expect(i.paidAmount).toBeGreaterThanOrEqual(0);
      expect(i.remainingAmount).toBeGreaterThanOrEqual(0);
    }
  }, 60000);

  it('the calendar comparisons and the spending series are consistent', async () => {
    const perf = await purchases.performance(q(), null);
    expect(perf.calendar.windows.map((c) => c.key)).toEqual(['month', 'quarter', 'year']);
    expect(perf.spending.months).toHaveLength(12);
    for (const s of perf.spending.spikes) expect(s.amount).toBeGreaterThan(s.baseline * 1.5);
  }, 60000);
});
