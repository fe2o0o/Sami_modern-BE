import { DataSource } from 'typeorm';
import { dataSourceOptions } from '../src/database/data-source';
import { ProductIncomeReportService } from '../src/modules/accounting-report/product-income-report.service';
import { ProfitLossReportService } from '../src/modules/accounting-report/profit-loss-report.service';
import { ProfitLossQueryDto } from '../src/modules/accounting-report/dto/profit-loss-query.dto';
import { FinancialCenterLedgerService } from '../src/modules/financial-center/financial-center-ledger.service';
import { FinancialCenterLiquidityService } from '../src/modules/financial-center/financial-center-liquidity.service';
import { SalesDashboardQueryDto } from '../src/modules/sales-dashboard/dto/sales-dashboard-query.dto';
import { SalesDashboardService } from '../src/modules/sales-dashboard/sales-dashboard.service';
import { SalesFulfilmentService } from '../src/modules/sales-dashboard/sales-fulfilment.service';
import { SalesReturnsService } from '../src/modules/sales-dashboard/sales-returns.service';

/**
 * READ-ONLY reconciliation of the sales dashboard against a real database
 * (whatever DB_* in .env points at — run it on a dev / staging copy):
 *   SALES_DASHBOARD_DB_TEST=1 SALES_DASHBOARD_FROM=2026-12-01 SALES_DASHBOARD_TO=2026-12-31 npm run test:e2e -- sales-dashboard
 * Every endpoint's figures must agree with each other and with the profit &
 * loss report, whatever the data. Nothing is written.
 */
const enabled = process.env.SALES_DASHBOARD_DB_TEST === '1';
const from = process.env.SALES_DASHBOARD_FROM ?? `${new Date().getFullYear()}-01-01`;
const to = process.env.SALES_DASHBOARD_TO ?? `${new Date().getFullYear()}-12-31`;
const near = (a: number, b: number) => expect(Math.abs(a - b)).toBeLessThan(0.05);

(enabled ? describe : describe.skip)('sales dashboard ↔ database (read-only)', () => {
  let ds: DataSource;
  let sales: SalesDashboardService;
  let fulfilment: SalesFulfilmentService;
  let returns: SalesReturnsService;
  let profitLoss: ProfitLossReportService;
  const q = () => Object.assign(new SalesDashboardQueryDto(), { dateFrom: from, dateTo: to, compare: 'previous' });

  beforeAll(async () => {
    ds = await new DataSource({ ...dataSourceOptions, migrationsRun: false, synchronize: false }).initialize();
    const productIncome = new ProductIncomeReportService(ds);
    profitLoss = new ProfitLossReportService(ds, productIncome);
    const ledger = new FinancialCenterLedgerService(ds, profitLoss);
    const liquidity = new FinancialCenterLiquidityService(ds, ledger);
    sales = new SalesDashboardService(ds, ledger, liquidity);
    fulfilment = new SalesFulfilmentService(ds, ledger, productIncome);
    returns = new SalesReturnsService(ds, ledger);
  }, 60000);

  afterAll(async () => {
    await ds?.destroy();
  });

  it('net sales equal the profit & loss report; trend, branches and customers add up to them', async () => {
    const perf = await sales.performance(q(), null);
    const pl = await profitLoss.report(Object.assign(new ProfitLossQueryDto(), { dateFrom: from, dateTo: to }), null);
    const net = perf.kpis.netSales.value!;
    near(net, pl.sales.netSales);
    near(perf.kpis.grossSales.value!, pl.sales.grossSales);
    near(perf.kpis.returns.value!, pl.sales.returns);
    expect(perf.kpis.invoiceCount.value).toBe(pl.sales.invoiceCount);
    near(perf.trend.reduce((s, b) => s + b.netSales, 0), net);
    near(perf.branches.reduce((s, b) => s + b.netSales, 0), net);
    const cust = await sales.customers(q(), null);
    near(cust.summary.netSales, net);
  }, 60000);

  it('payment methods cover every posted invoice once', async () => {
    const perf = await sales.performance(q(), null);
    const [row]: { t: string; n: string }[] = await ds.query(
      `SELECT COALESCE(SUM(total_amount),0) t, COUNT(*) n FROM sales_invoices WHERE deleted_at IS NULL AND status='posted' AND invoice_date BETWEEN ? AND ?`,
      [from, to],
    );
    near(perf.paymentMethods.reduce((s, m) => s + m.amount, 0), Number(row.t));
    expect(perf.statuses.document.find((s) => s.status === 'posted')!.count).toBe(Number(row.n));
  }, 60000);

  it('receivables agree between the subledger sum and the FIFO aging', async () => {
    const [perf, recv] = await Promise.all([sales.performance(q(), null), sales.receivables(q(), null)]);
    near(perf.kpis.receivables.value!, recv.summary.outstanding);
    near(perf.kpis.collections.value!, recv.summary.collected);
    const a = recv.aging;
    near(a.current + a.d1_30 + a.d31_60 + a.d61_90 + a.d90_plus, recv.summary.openBalance);
  }, 60000);

  it('products and deliveries are internally consistent', async () => {
    const [prod, del] = await Promise.all([fulfilment.products(q(), null), fulfilment.deliveries(q(), null)]);
    near(prod.categories.reduce((s, c) => s + c.netRevenue, 0), prod.summary.netRevenue);
    for (const p of prod.profitable) expect(p.cogsAvailable).toBe(true);
    expect(del.states.reduce((s, x) => s + x.count, 0)).toBe(del.summary.total);
    for (const o of del.open) expect(['pending', 'partial']).toContain(o.state);
  }, 60000);

  it('activity pages through every invoice of the period, and paid + returned + remaining = total', async () => {
    const first = await sales.activity(Object.assign(q(), { page: 1, perPage: 100 }), null);
    const [row]: { n: string }[] = await ds.query(`SELECT COUNT(*) n FROM sales_invoices WHERE deleted_at IS NULL AND invoice_date BETWEEN ? AND ?`, [from, to]);
    expect(first.meta.totalItems).toBe(Number(row.n));
    for (const i of first.items.filter((x) => x.status === 'posted')) {
      expect(i.paidAmount! + i.returnedAmount! + i.remainingAmount!).toBeLessThanOrEqual(i.totalAmount + 0.01);
      expect(i.remainingAmount).toBeGreaterThanOrEqual(0);
    }
  }, 60000);

  it('returns section: every breakdown adds up to the returns of the performance section and the P&L', async () => {
    const [ret, perf, prod] = await Promise.all([returns.returns(q(), null), sales.performance(q(), null), fulfilment.products(q(), null)]);
    const value = ret.summary.value.value!;
    near(value, perf.kpis.returns.value!);
    near(value, prod.summary.returns);
    if (ret.summary.returnRate.value != null) near(ret.summary.returnRate.value, perf.kpis.returnRate.value!);
    near(ret.trend.reduce((s, t) => s + t.value, 0), value);
    expect(ret.trend.reduce((s, t) => s + t.count, 0)).toBe(ret.summary.count.value);
    near(ret.byBranch.reduce((s, b) => s + b.value, 0), value);
    near(ret.byCategory.reduce((s, c) => s + c.value, 0), value);
    near(ret.age.reduce((s, a) => s + a.value, 0), value);
    near(ret.byReason.reduce((s, a) => s + a.value, 0), value);
    near(ret.byReason.reduce((s, a) => s + a.lostProfit, 0), ret.summary.lostProfit.value!);
    near(ret.handling.payment.reduce((s, p) => s + p.value, 0), value);
    near(ret.handling.payment.reduce((s, p) => s + p.totalWithVat, 0), ret.summary.totalWithVat);
    near(ret.handling.saleKind.reduce((s, k) => s + k.value, 0), value);
    near(ret.handling.disposition.reduce((s, d) => s + d.value, 0), value);
    near(ret.handling.refunds.reduce((s, r) => s + r.totalWithVat, 0), ret.handling.payment.find((p) => p.paymentType === 'cash')!.totalWithVat);
    expect(ret.lines.length).toBe(Math.min(ret.totalLines, 500));
    for (const p of ret.highReturnRate) expect(p.returnRatePct!).toBeGreaterThanOrEqual(ret.thresholds.highReturnRatePct);
  }, 60000);
});
