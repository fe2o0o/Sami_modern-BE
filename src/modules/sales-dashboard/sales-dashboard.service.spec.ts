import { DataSource } from 'typeorm';
import { FinancialCenterLedgerService } from '../financial-center/financial-center-ledger.service';
import { FinancialCenterLiquidityService } from '../financial-center/financial-center-liquidity.service';
import { ProductIncomeReportService } from '../accounting-report/product-income-report.service';
import { SalesDashboardQueryDto } from './dto/sales-dashboard-query.dto';
import { SalesDashboardService } from './sales-dashboard.service';
import { SalesFulfilmentService } from './sales-fulfilment.service';

/**
 * Service-level tests over a stubbed DataSource: each SQL statement is
 * answered by the first route whose pattern matches it, so these check the
 * aggregation done in TypeScript (splits, attribution, settlement, states)
 * and the filters the SQL receives — not MariaDB itself (see
 * test/sales-dashboard.e2e-spec.ts for the read-only check on a real database).
 */
type Route = [RegExp, (sql: string, params: unknown[]) => unknown[]];

function stubDataSource(routes: Route[]) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const ds = {
    query: jest.fn(async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      const r = routes.find(([re]) => re.test(sql));
      return r ? r[1](sql, params) : [];
    }),
  } as unknown as DataSource;
  return { ds, calls };
}

const window = {
  from: '2026-12-01',
  to: '2026-12-31',
  bucket: 'day',
  compare: { mode: 'previous', from: '2026-10-31', to: '2026-11-30' },
};
const ledger = { window: () => window } as unknown as FinancialCenterLedgerService;
const q = Object.assign(new SalesDashboardQueryDto(), { dateFrom: '2026-12-01', dateTo: '2026-12-31', compare: 'previous' });

describe('SalesDashboardService', () => {
  describe('performance', () => {
    const current = (params: unknown[]) => params[0] === '2026-12-01';
    const routes: Route[] = [
      [/FROM sales_invoices si\s+WHERE .*GROUP BY d/s, (_s, p) =>
        current(p)
          ? [
              { d: '2026-12-01', n: '2', gross: '1100', disc: '100', net: '1000', total: '1140' },
              { d: '2026-12-02', n: '1', gross: '500', disc: '0', net: '500', total: '570' },
            ]
          : [{ d: '2026-11-10', n: '1', gross: '600', disc: '0', net: '600', total: '684' }]],
      [/FROM sales_returns sr\s+WHERE .*GROUP BY d/s, (_s, p) => (current(p) ? [{ d: '2026-12-02', n: '1', net: '200', total: '228' }] : [])],
      [/SUM\(t\.credit - t\.debit\) amt/, (_s, p) => (current(p) ? [{ d: '2026-12-01', amt: '900' }] : [])],
      [/SUM\(t\.debit - t\.credit\),0\) bal/, (_s, p) => [{ bal: p[0] === '2026-12-31' ? '1500' : '1000' }]],
      [/si\.payment_type pt, si\.cash_account_id/, () => [
        { pt: 'credit', acc: null, splits: null, total: '570' },
        { pt: 'cash', acc: 'T1', splits: null, total: '600' },
        { pt: 'cash', acc: null, splits: JSON.stringify([{ treasuryId: 'x', amount: 300 }, { bankAccountId: 'y', cashAccountId: 'B1', amount: 240 }]), total: '540' },
      ]],
      [/SELECT account_id a FROM treasuries/, () => [{ a: 'T1' }]],
      [/SELECT account_id a FROM bank_accounts/, () => [{ a: 'B1' }]],
      [/GROUP BY si\.status/, () => [{ status: 'posted', n: '3', total: '1710' }, { status: 'draft', n: '1', total: '50' }]],
      [/GROUP BY si\.delivery_status/, () => [{ status: 'delivered', n: '2' }, { status: 'pending', n: '1' }]],
      [/GROUP BY si\.branch_id/, (_s, p) => (current(p) ? [{ b: 'B-A', n: '3', net: '1500' }] : [{ b: 'B-A', n: '1', net: '600' }])],
      [/GROUP BY sr\.branch_id/, (_s, p) => (current(p) ? [{ b: 'B-A', net: '200' }] : [])],
      [/SELECT id, name FROM branches/, () => [{ id: 'B-A', name: 'الرئيسي' }]],
      // salespeople: e1 on two invoices (1000 net), e2 shares one of them (600)
      [/GROUP BY c\.employee_id/, (sql) => (/sales_returns/.test(sql) ? [{ id: 'e1', net: '200' }] : [{ id: 'e1', n: '2', net: '1000' }, { id: 'e2', n: '1', net: '600' }])],
      [/FROM sales_returns sr[\s\S]*NOT EXISTS/, () => [{ net: '0' }]],
      [/FROM sales_invoices si[\s\S]*NOT EXISTS/, () => [{ n: '1', net: '500' }]],
      [/FROM employees/, () => [{ id: 'e1', name: 'أحمد', name_en: 'Ahmed' }]],
      [/MAX\(employee_name\)/, () => [{ id: 'e2', name: 'سارة' }]],
    ];

    it('builds KPIs from posted documents; collections are not sales', async () => {
      const { ds } = stubDataSource(routes);
      const svc = new SalesDashboardService(ds, ledger, {} as FinancialCenterLiquidityService);
      const r = await svc.performance(q, null);
      expect(r.kpis.grossSales.value).toBe(1600);
      expect(r.kpis.discounts.value).toBe(100);
      expect(r.kpis.netSales.value).toBe(1300); // 1500 invoiced − 200 returned
      expect(r.kpis.netSales.previous).toBe(600);
      expect(r.kpis.invoiceCount.value).toBe(3);
      expect(r.kpis.averageOrderValue.value).toBe(433.33);
      expect(r.kpis.collections.value).toBe(900);
      expect(r.kpis.billed.value).toBe(1482); // 1710 − 228 (incl. VAT)
      expect(r.kpis.collectionRate.value).toBe(60.73);
      expect(r.kpis.receivables.value).toBe(1500);
    });

    it('trend buckets add up to the KPIs and align the previous period by index', async () => {
      const { ds } = stubDataSource(routes);
      const r = await new SalesDashboardService(ds, ledger, {} as FinancialCenterLiquidityService).performance(q, null);
      expect(r.grouping).toBe('day');
      expect(r.trend).toHaveLength(31);
      expect(r.trend.reduce((s, b) => s + b.netSales, 0)).toBe(1300);
      expect(r.trend[1]).toMatchObject({ bucket: '2026-12-02', netSales: 300, returns: 200 });
      // 2026-11-10 is the 11th day of the previous window (from 2026-10-31)
      expect(r.trend[10].previousNetSales).toBe(600);
    });

    it('splits cash invoices between treasury and bank, including split payments', async () => {
      const { ds } = stubDataSource(routes);
      const r = await new SalesDashboardService(ds, ledger, {} as FinancialCenterLiquidityService).performance(q, null);
      const m = Object.fromEntries(r.paymentMethods.map((x) => [x.method, x]));
      expect(m.credit).toMatchObject({ amount: 570, invoices: 1 });
      expect(m.treasury).toMatchObject({ amount: 900, invoices: 2 });
      expect(m.bank).toMatchObject({ amount: 240, invoices: 1 });
      expect(m.other.amount).toBe(0);
    });

    it('reports every document status and attributes salespeople without hiding unassigned sales', async () => {
      const { ds } = stubDataSource(routes);
      const r = await new SalesDashboardService(ds, ledger, {} as FinancialCenterLiquidityService).performance(q, null);
      expect(r.statuses.document.map((s) => s.status)).toEqual(['posted', 'draft', 'reversed', 'cancelled']);
      expect(r.statuses.document[1]).toEqual({ status: 'draft', count: 1, amount: 50 });
      expect(r.salespeople.rows[0]).toMatchObject({ employeeId: 'e1', name: 'أحمد', netSales: 800, invoices: 2, returns: 200, averageOrderValue: 400 });
      expect(r.salespeople.rows[1]).toMatchObject({ employeeId: 'e2', name: 'سارة', netSales: 600 });
      expect(r.salespeople.unassigned).toMatchObject({ netSales: 500, invoices: 1 });
      expect(r.branches[0]).toMatchObject({ branchName: 'الرئيسي', netSales: 1300, previousNetSales: 600, sharePct: 100 });
    });

    it('passes the branch filter and scope to every query', async () => {
      const { ds, calls } = stubDataSource(routes);
      await new SalesDashboardService(ds, ledger, {} as FinancialCenterLiquidityService).performance(Object.assign(new SalesDashboardQueryDto(), q, { branchId: 'B-A' }), ['B-A', 'B-B']);
      const scoped = calls.filter((c) => /sales_invoices si|sales_returns sr|customer_transactions/.test(c.sql) && !/FROM treasuries|FROM bank_accounts/.test(c.sql));
      expect(scoped.length).toBeGreaterThan(10);
      for (const c of scoped) {
        expect(c.sql).toMatch(/branch_id\) = \?|branch_id = \?/);
        expect(c.params).toContainEqual(['B-A', 'B-B']);
      }
    });

    it('an empty branch scope matches nothing', async () => {
      const { ds, calls } = stubDataSource(routes);
      await new SalesDashboardService(ds, ledger, {} as FinancialCenterLiquidityService).performance(q, []);
      expect(calls.filter((c) => /si\.invoice_date BETWEEN/.test(c.sql)).every((c) => c.sql.includes('1 = 0'))).toBe(true);
    });
  });

  describe('activity', () => {
    it('settles posted invoices from the FIFO position and keeps returns apart from payments', async () => {
      const { ds, calls } = stubDataSource([
        [/SELECT COUNT\(\*\) n FROM sales_invoices/, () => [{ n: '23' }]],
        [/LIMIT \? OFFSET \?/, () => [
          { id: 'i1', num: 'SI-1', d: '2026-12-02', cid: 'c1', cname: 'عميل', wname: null, bname: 'الرئيسي', total: '90000', returned: '30000', status: 'posted', ds: 'delivered', pt: 'credit', sp: 'أحمد' },
          { id: 'i2', num: null, d: '2026-12-03', cid: 'c1', cname: 'عميل', wname: null, bname: 'الرئيسي', total: '500', returned: '0', status: 'draft', ds: 'pending', pt: 'credit', sp: null },
        ]],
      ]);
      const liquidity = {
        customerPositions: jest.fn(async () => new Map([['c1', { openItems: [{ sourceType: 'sales_invoice', sourceId: 'i1', amount: 50000 }] }]])),
      } as unknown as FinancialCenterLiquidityService;
      const svc = new SalesDashboardService(ds, ledger, liquidity);
      const page = await svc.activity(Object.assign(new SalesDashboardQueryDto(), q, { page: 3, perPage: 10, search: 'SI', sortField: 'totalAmount', sortOrder: 'asc' }), null);

      expect(page.meta).toMatchObject({ totalItems: 23, currentPage: 3, totalPages: 3 });
      expect(page.items[0]).toMatchObject({ paidAmount: 10000, returnedAmount: 30000, remainingAmount: 50000 });
      expect(page.items[1]).toMatchObject({ paidAmount: null, remainingAmount: null });
      expect(liquidity.customerPositions).toHaveBeenCalledWith(['c1'], expect.any(String));

      const list = calls.find((c) => /LIMIT \? OFFSET \?/.test(c.sql))!;
      expect(list.sql).toMatch(/ORDER BY si\.total_amount ASC/);
      expect(list.params.slice(-2)).toEqual([10, 20]);
      expect(list.params).toContain('%SI%');
    });
  });
});

describe('SalesFulfilmentService.deliveries', () => {
  const order = (o: Record<string, unknown>) => ({
    num: 'DN', d: '2026-12-01', expected: null, promise: null, lastActual: null, status: 'draft', progress: 'pending', source: 'invoice',
    invoiceId: 'i', invoiceNumber: 'SI', customerId: 'c', customerName: 'عميل', branchName: 'الرئيسي', ordered: '2', delivered: '0', ...o,
  });

  it('classifies orders, measures completion and duration, and lists the backlog', async () => {
    const { ds } = stubDataSource([
      [/sd\.delivery_date BETWEEN/, () => [
        order({ id: 'a', progress: 'delivered', lastActual: '2026-12-05', expected: '2026-12-04', delivered: '2' }),
        order({ id: 'b', status: 'posted', progress: 'delivered', source: 'standalone' }),
        order({ id: 'c', progress: 'partial', promise: '2000-01-01', delivered: '1' }),
        order({ id: 'd' }),
        order({ id: 'e', progress: 'cancelled' }),
      ]],
      [/sd\.delivery_date < \?/, () => [order({ id: 'old', d: '2026-11-01', expected: '2000-01-02' })]],
    ]);
    const svc = new SalesFulfilmentService(ds, ledger, {} as ProductIncomeReportService);
    const r = await svc.deliveries(q, null);

    expect(r.summary).toMatchObject({ total: 5, delivered: 2, partial: 1, pending: 1, cancelled: 1, delayed: 1, withoutExpectedDate: 1, backlog: 1, backlogDelayed: 1 });
    expect(r.summary.completionRate).toBe(50); // 2 of the 4 not cancelled
    // only the invoice order with a confirmation date is timed (standalone notes are delivered on creation)
    expect(r.summary).toMatchObject({ averageDays: 4, timedOrders: 1, onTimeRate: 0 });
    expect(r.states.reduce((s, x) => s + x.count, 0)).toBe(5);
    // delayed first, then by expected date; delivered/cancelled orders are not listed
    expect(r.open.map((o) => o.id)).toEqual(['c', 'old', 'd']);
    expect(r.open[0]).toMatchObject({ delayed: true, expectedDate: '2000-01-01', expectedFromOrder: false });
    expect(r.open[1].inPeriod).toBe(false);
  });
});
