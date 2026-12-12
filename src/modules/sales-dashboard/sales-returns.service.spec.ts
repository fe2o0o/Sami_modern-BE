import { DataSource } from 'typeorm';
import { FinancialCenterLedgerService } from '../financial-center/financial-center-ledger.service';
import { SalesDashboardQueryDto } from './dto/sales-dashboard-query.dto';
import { SalesReturnsService } from './sales-returns.service';

/**
 * Aggregation of the returns section over a stubbed DataSource (each SQL
 * statement answered by the first matching route). The SQL itself is checked
 * against a real database by test/sales-dashboard.e2e-spec.ts.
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
  compare: { mode: 'previous', from: '2026-11-01', to: '2026-11-30' },
};
const ledger = { window: () => window } as unknown as FinancialCenterLedgerService;
const q = Object.assign(new SalesDashboardQueryDto(), { dateFrom: '2026-12-01', dateTo: '2026-12-31', compare: 'previous', grouping: 'month' });
const current = (p: unknown[]) => p[0] === '2026-12-01';

const routes: Route[] = [
  // lines table
  [/SELECT COUNT\(\*\) n FROM sales_return_items/, () => [{ n: '3' }]],
  [/TRIM\(COALESCE\(sr\.notes/, () => [{ n: '1' }]],
  [/ORDER BY sr\.return_date DESC/, () => [
    { rid: 'R1', rnum: 'SR-1', d: '2026-12-02', cid: 'WALK', cname: 'عميل نقدي', cname_en: null, walk: ' محمد ', iid: 'I1', inum: 'SI-1', idate: '2026-11-29', quick: 1, pt: 'cash', pid: 'P1', nm: 'كرسي', nm_en: 'Chair', un: 'قطعة', qty: '1', val: '100', reason: 'delay', notes: '  ' },
  ]],
  // reasons: one older return without a reason
  [/SUM\(sr\.taxable_amount\) val FROM sales_returns sr\s+WHERE .*GROUP BY sr\.reason/s, () => [{ r: 'wrong_size', n: '1', val: '200' }, { r: null, n: '1', val: '100' }]],
  [/GROUP BY sr\.reason/, () => [{ r: 'wrong_size', lp: '90' }, { r: null, lp: '30' }]],
  // period figures
  [/SELECT DATE_FORMAT\(sr\.return_date/, (_s, p) => (current(p) ? [{ d: '2026-12-02', n: '2', val: '300' }] : [{ d: '2026-11-05', n: '1', val: '100' }])],
  [/SELECT DATE_FORMAT\(si\.invoice_date/, (_s, p) => (current(p) ? [{ d: '2026-12-01', val: '3000' }] : [{ d: '2026-11-01', val: '2000' }])],
  [/COUNT\(DISTINCT sr\.sales_invoice_id\) inv, COALESCE/, (_s, p) => (current(p) ? [{ inv: '2', total: '342', comm: '15' }] : [{ inv: '1', total: '114', comm: '0' }])],
  [/DATEDIFF/, (_s, p) => (current(p) ? [{ dd: '3', n: '1', val: '100' }, { dd: '40', n: '1', val: '200' }] : [{ dd: '10', n: '1', val: '100' }])],
  [/SELECT SUM\(\(ri\.net_before_tax/, (_s, p) => [{ lp: current(p) ? '120' : '40' }]],
  // products: one product in two units — never added together
  [/GROUP BY ri\.product_id, ri\.unit_id/, () => [
    { pid: 'P1', uid: 'U1', nm: 'كرسي', nm_en: 'Chair', code: 'C-1', un: 'قطعة', qty: '2', val: '200', lp: '80', n: '2' },
    { pid: 'P1', uid: 'U2', nm: 'كرسي', nm_en: 'Chair', code: 'C-1', un: 'طقم', qty: '1', val: '100', lp: '40', n: '1' },
  ]],
  [/GROUP BY sii\.product_id, sii\.unit_id/, () => [
    { pid: 'P1', uid: 'U1', qty: '10', val: '1000' },
    { pid: 'P1', uid: 'U2', qty: '50', val: '2000' },
  ]],
  [/GROUP BY p\.category_id/, () => [{ id: null, nm: null, nm_en: null, val: '300', n: '2' }]],
  // customers
  [/FROM customers WHERE code = \?/, () => [{ id: 'WALK' }]],
  [/GROUP BY sr\.customer_id/, () => [
    { id: 'C1', nm: 'شركة', nm_en: null, code: 'CU-1', n: '1', inv: '1', val: '200' },
    { id: 'WALK', nm: 'عميل نقدي', nm_en: null, code: 'QUICK-SALE', n: '1', inv: '1', val: '100' },
  ]],
  [/GROUP BY si\.customer_id/, () => [{ id: 'C1', val: '1000' }, { id: 'WALK', val: '500' }]],
  // salespeople
  [/GROUP BY rc\.employee_id/, () => [{ id: 'e1', amt: '15' }]],
  [/GROUP BY c\.employee_id/, (sql) => (/sales_returns/.test(sql) ? [{ id: 'e1', n: '1', val: '200' }] : [{ id: 'e1', val: '2000' }])],
  [/NOT EXISTS/, () => [{ n: '1', val: '100' }]],
  [/FROM employees/, () => [{ id: 'e1', name: 'أحمد', name_en: 'Ahmed' }]],
  // branches
  [/GROUP BY sr\.branch_id/, () => [{ b: 'B1', nm: 'الرئيسي', n: '2', val: '300' }]],
  [/GROUP BY si\.branch_id/, () => [{ b: 'B1', val: '3000' }]],
  // handling
  [/restocked_quantity \/ ri\.quantity/, () => [{ stock: '150', closed: '100', total: '300', stops: '1', continues: '0' }]],
  [/GROUP BY sr\.payment_type/, () => [{ pt: 'cash', n: '1', val: '100', total: '114' }, { pt: 'credit', n: '1', val: '200', total: '228' }]],
  [/GROUP BY q/, () => [{ q: 1, n: '1', val: '100' }, { q: 0, n: '1', val: '200' }]],
  // a stored treasury, and an older return on a GL account two treasuries share
  [/GROUP BY sr\.treasury_id/, () => [
    { tid: 'T2', bid: null, acc: 'A1', n: '1', total: '60' },
    { tid: null, bid: null, acc: 'A1', n: '1', total: '54' },
  ]],
  [/FROM treasuries WHERE id IN/, () => [{ id: 'T2', name: 'خزنة 2' }]],
  [/FROM treasuries WHERE account_id IN/, () => [{ acc: 'A1', id: 'T1', name: 'خزنة 1' }, { acc: 'A1', id: 'T2', name: 'خزنة 2' }]],
  [/FROM chart_of_accounts/, () => [{ id: 'A1', ar: 'النقدية', en: 'Cash' }]],
];

describe('SalesReturnsService', () => {
  it('builds KPIs with comparison, rate over invoiced and the lost profit', async () => {
    const { ds } = stubDataSource(routes);
    const r = await new SalesReturnsService(ds, ledger).returns(q, null);
    expect(r.summary.value).toEqual({ value: 300, previous: 100, changePct: 200 });
    expect(r.summary.count.value).toBe(2);
    expect(r.summary.invoices.value).toBe(2);
    expect(r.summary.returnRate).toMatchObject({ value: 10, previous: 5 }); // 300/3000, 100/2000
    expect(r.summary.lostProfit).toMatchObject({ value: 120, previous: 40 });
    expect(r.summary.commissionReturned.value).toBe(15);
    expect(r.summary.averageDays.value).toBe(21.5); // (3 + 40) / 2
    expect(r.summary).toMatchObject({ totalWithVat: 342, invoiced: 3000, customers: 1, withNotes: 1, highReturnRateProducts: 1 });
    expect(r.trend).toEqual([
      expect.objectContaining({ bucket: '2026-12', value: 300, count: 2, invoiced: 3000, returnRate: 10, previousValue: 100, previousReturnRate: 5 }),
    ]);
  });

  it('rates products per unit against the same unit sold and flags the high ones', async () => {
    const { ds } = stubDataSource(routes);
    const r = await new SalesReturnsService(ds, ledger).returns(q, null);
    expect(r.byProduct.map((p) => [p.unitName, p.quantity, p.soldQuantity, p.returnRatePct, p.highReturnRate])).toEqual([
      ['قطعة', 2, 10, 20, true],
      ['طقم', 1, 50, 2, false],
    ]);
    expect(r.highReturnRate.map((p) => p.unitId)).toEqual(['U1']);
    expect(r.summary.mostReturned).toMatchObject({ unitName: 'قطعة', quantity: 2, value: 200 });
    expect(r.byCategory).toEqual([expect.objectContaining({ categoryId: null, name: 'بدون تصنيف', value: 300, sharePct: 100 })]);
  });

  it('keeps the walk-in customer apart and rates customers, salespeople and branches', async () => {
    const { ds } = stubDataSource(routes);
    const r = await new SalesReturnsService(ds, ledger).returns(q, null);
    expect(r.byCustomer.map((c) => c.customerId)).toEqual(['C1']);
    expect(r.byCustomer[0]).toMatchObject({ value: 200, invoiced: 1000, returnRate: 20 });
    expect(r.walkIn).toMatchObject({ value: 100, invoiced: 500, returnRate: 20 });
    expect(r.bySalesperson).toEqual([
      expect.objectContaining({ employeeId: 'e1', name: 'أحمد', value: 200, invoiced: 2000, returnRate: 10, commissionReturned: 15 }),
    ]);
    expect(r.unassigned).toEqual({ returns: 1, value: 100 });
    expect(r.byBranch).toEqual([expect.objectContaining({ branchId: 'B1', value: 300, invoiced: 3000, returnRate: 10, sharePct: 100 })]);
  });

  it('buckets the time to return and splits the handling', async () => {
    const { ds } = stubDataSource(routes);
    const r = await new SalesReturnsService(ds, ledger).returns(q, null);
    expect(r.age.map((a) => [a.bucket, a.count, a.value])).toEqual([
      ['0-7', 1, 100],
      ['8-30', 0, 0],
      ['31-90', 1, 200],
      ['90+', 0, 0],
    ]);
    expect(r.handling.disposition).toEqual([
      { key: 'restocked', value: 150, sharePct: 50 },
      { key: 'closedManufacturing', value: 100, sharePct: 33.33 },
      { key: 'other', value: 50, sharePct: 16.67 },
    ]);
    expect(r.handling.manufacturing).toEqual({ stopped: 1, continued: 0 });
    expect(r.handling.payment).toEqual([
      { paymentType: 'cash', count: 1, value: 100, totalWithVat: 114 },
      { paymentType: 'credit', count: 1, value: 200, totalWithVat: 228 },
    ]);
    expect(r.handling.saleKind).toEqual([
      { kind: 'quick', count: 1, value: 100 },
      { kind: 'regular', count: 1, value: 200 },
    ]);
    // stored treasury by name; an older return on a shared GL account → the account
    expect(r.handling.refunds.map((x) => [x.kind, x.name, x.totalWithVat])).toEqual([
      ['treasury', 'خزنة 2', 60],
      ['account', 'النقدية', 54],
    ]);
  });

  it('reports every reason in a fixed order, older returns as unspecified', async () => {
    const { ds } = stubDataSource(routes);
    const r = await new SalesReturnsService(ds, ledger).returns(q, null);
    expect(r.byReason.map((x) => [x.reason, x.count, x.value, x.lostProfit])).toEqual([
      ['manufacturing_defect', 0, 0, 0],
      ['wrong_size', 1, 200, 90],
      ['delay', 0, 0, 0],
      ['changed_mind', 0, 0, 0],
      ['other', 0, 0, 0],
      ['unspecified', 1, 100, 30],
    ]);
    expect(r.summary).toMatchObject({ withReason: 1, topReason: 'wrong_size' });
  });

  it('lists return lines with the walk-in name and trims empty notes', async () => {
    const { ds } = stubDataSource(routes);
    const r = await new SalesReturnsService(ds, ledger).returns(q, null);
    expect(r.totalLines).toBe(3);
    expect(r.lines[0]).toMatchObject({ reason: 'delay', customerName: 'محمد', walkIn: true, quickSale: true, notes: null, invoiceDate: '2026-11-29' });
  });

  it('applies the branch and the caller scope to every query', async () => {
    const { ds, calls } = stubDataSource(routes);
    await new SalesReturnsService(ds, ledger).returns(Object.assign(new SalesDashboardQueryDto(), { ...q, branchId: 'B1' }), ['B1', 'B2']);
    const dated = calls.filter((c) => /BETWEEN \? AND \?/.test(c.sql));
    expect(dated.length).toBeGreaterThan(10);
    for (const c of dated) {
      expect(c.sql).toMatch(/branch_id = \? AND .*branch_id IN \(\?\)/s);
      expect(c.params).toContain('B1');
    }
  });
});
