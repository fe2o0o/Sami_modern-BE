import { DataSource } from 'typeorm';
import { FinancialCenterLedgerService } from '../financial-center/financial-center-ledger.service';
import { FinancialCenterLiquidityService } from '../financial-center/financial-center-liquidity.service';
import { PurchaseDashboardQueryDto } from './dto/purchase-dashboard-query.dto';
import { PurchaseDashboardService } from './purchase-dashboard.service';
import { PurchaseItemsService } from './purchase-items.service';

/**
 * Service-level tests over a stubbed DataSource: each SQL statement is
 * answered by the first route whose pattern matches it, so these check the
 * aggregation done in TypeScript (paid, settlement, units, statuses) and the
 * filters the SQL receives — not MariaDB itself (see
 * test/purchase-dashboard.e2e-spec.ts for the read-only check on a real database).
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
const q = () => Object.assign(new PurchaseDashboardQueryDto(), { dateFrom: '2026-12-01', dateTo: '2026-12-31', compare: 'previous' });
const current = (params: unknown[]) => params.includes('2026-12-01');

const position = (open: { sourceId: string; amount: number; dueDate: string; daysOverdue: number }[]) => ({
  charges: 0,
  payments: 0,
  returns: 0,
  outstanding: open.reduce((s, o) => s + o.amount, 0),
  openItems: open.map((o) => ({ date: o.dueDate, sourceType: 'purchase_invoice', ...o })),
  aging: { current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90_plus: 0 },
  overdue: 0,
  oldestDueDate: null,
  maxDaysOverdue: 0,
});

describe('PurchaseDashboardService', () => {
  describe('activity', () => {
    const rows = [
      { id: 'I1', num: 'PI-1', snum: 'S-9', d: '2026-12-02', sid: 'S1', sname: 'مورد', sname_en: null, bname: 'الرئيسي', total: '1140', returned: '0', status: 'posted', pt: 'credit' },
      { id: 'I2', num: 'PI-2', snum: null, d: '2026-12-03', sid: 'S1', sname: 'مورد', sname_en: null, bname: 'الرئيسي', total: '570', returned: '114', status: 'posted', pt: 'cash' },
      { id: 'I3', num: null, snum: null, d: '2026-12-04', sid: 'S2', sname: 'آخر', sname_en: 'Other', bname: null, total: '300', returned: '0', status: 'draft', pt: 'credit' },
    ];
    const routes: Route[] = [
      [/SELECT COUNT\(\*\) n FROM purchase_invoices/, () => [{ n: '3' }]],
      [/FROM purchase_invoices pi LEFT JOIN suppliers/, () => rows],
    ];

    it('credit invoices settle from the FIFO position, cash invoices are paid, drafts have no settlement', async () => {
      const { ds } = stubDataSource(routes);
      const partyPositions = jest.fn(async () => new Map([['S1', position([{ sourceId: 'I1', amount: 400, dueDate: '2026-12-02', daysOverdue: 3 }])]]));
      const svc = new PurchaseDashboardService(ds, ledger, { partyPositions } as unknown as FinancialCenterLiquidityService);
      const r = await svc.activity(q(), null);
      expect(partyPositions).toHaveBeenCalledWith('supplier', ['S1'], expect.any(String));
      const [credit, cash, draft] = r.items;
      expect(credit).toMatchObject({ paidAmount: 740, remainingAmount: 400, dueDate: '2026-12-02', daysOverdue: 3 });
      expect(cash).toMatchObject({ paidAmount: 456, returnedAmount: 114, remainingAmount: 0, dueDate: null });
      expect(draft).toMatchObject({ paidAmount: null, remainingAmount: null });
      expect(r.meta.totalItems).toBe(3);
    });

    it('passes search, status, supplier, payment type and branch scope to the SQL', async () => {
      const { ds, calls } = stubDataSource(routes);
      const svc = new PurchaseDashboardService(ds, ledger, { partyPositions: async () => new Map() } as unknown as FinancialCenterLiquidityService);
      const sup = '7d0e075e-1f11-4c43-8473-14ad86f30c62';
      await svc.activity(Object.assign(q(), { search: 'PI-1', status: 'posted', supplierId: sup, paymentType: 'credit', sortField: 'supplierName', sortOrder: 'asc' }), ['B1']);
      const list = calls.find((c) => /LIMIT \? OFFSET \?/.test(c.sql))!;
      expect(list.sql).toMatch(/pi\.status = \?/);
      expect(list.sql).toMatch(/pi\.payment_type = \?/);
      expect(list.sql).toMatch(/pi\.supplier_id = \?/);
      expect(list.sql).toMatch(/pi\.branch_id IN \(\?\)/);
      expect(list.sql).toMatch(/ORDER BY s\.name ASC/);
      expect(list.params).toEqual(['2026-12-01', '2026-12-31', 'posted', 'credit', sup, '%PI-1%', '%PI-1%', '%PI-1%', ['B1'], 10, 0]);
    });

    it('a user without branches sees nothing', async () => {
      const { ds, calls } = stubDataSource(routes);
      const svc = new PurchaseDashboardService(ds, ledger, { partyPositions: async () => new Map() } as unknown as FinancialCenterLiquidityService);
      await svc.activity(q(), []);
      expect(calls[0].sql).toMatch(/1 = 0/);
    });
  });

  describe('suppliers', () => {
    const routes: Route[] = [
      [/SELECT pi\.supplier_id id, COUNT\(\*\) n/, (_s, p) => (current(p) ? [{ id: 'S1', n: '2', net: '1000', cash: '570' }] : [{ id: 'S1', n: '1', net: '400', cash: '0' }])],
      [/SELECT pr\.supplier_id id, COUNT\(\*\) n/, (_s, p) => (current(p) ? [{ id: 'S1', n: '1', net: '100', cash: '114' }] : [])],
      [/IS NULL AND \(t\.type IN \('payment','receipt'\)[\s\S]*GROUP BY t\.supplier_id/, (_s, p) => (current(p) ? [{ id: 'S1', amt: '300' }] : [])],
      [/SUM\(t\.credit - t\.debit\) bal[\s\S]*GROUP BY t\.supplier_id/, () => [{ id: 'S1', bal: '700' }, { id: 'S3', bal: '250' }]],
      [/MAX\(pi\.invoice_date\)/, () => [{ id: 'S1', last: '2026-12-20' }]],
      [/FROM suppliers WHERE deleted_at IS NULL AND is_active = 1/, () => [{ n: '5' }]],
      [/FROM suppliers WHERE id IN/, () => [{ id: 'S1', name: 'مورد ١', name_en: null, code: 'SUP-1' }, { id: 'S3', name: 'مورد ٣', name_en: null, code: 'SUP-3' }]],
    ];

    it('paid = vouchers + cash purchases − cash refunds; suppliers with only a balance are listed', async () => {
      const { ds } = stubDataSource(routes);
      const liquidity = {
        supplierPayables: async () => ({ window, side: { summary: { total: 950, overdue: 250 }, parties: [{ id: 'S3', overdue: 250 }] } }),
      } as unknown as FinancialCenterLiquidityService;
      const r = await new PurchaseDashboardService(ds, ledger, liquidity).suppliers(q(), null);
      const s1 = r.rows.find((x) => x.supplierId === 'S1')!;
      expect(s1).toMatchObject({ invoices: 2, gross: 1000, returns: 100, net: 900, paid: 756, outstanding: 700, status: 'notDue', lastPurchase: '2026-12-20', sharePct: 100, previousNet: 400 });
      const s3 = r.rows.find((x) => x.supplierId === 'S3')!;
      expect(s3).toMatchObject({ invoices: 0, net: 0, outstanding: 250, overdue: 250, status: 'overdue' });
      expect(r.summary).toMatchObject({ activeSuppliers: 5, averagePerSupplier: 900, payables: 950 });
      expect(r.summary.purchasedFrom).toMatchObject({ value: 1, previous: 1 });
      expect(r.summary.topSupplier).toMatchObject({ supplierId: 'S1', net: 900 });
    });
  });

  describe('payables', () => {
    it('reports the balance composition, advances and suppliers without terms', async () => {
      const routes: Route[] = [
        [/END k,/, () => [
          { k: 'purchases', amt: '1000' },
          { k: 'manufacturing', amt: '300' },
          { k: 'payments', amt: '-400' },
          { k: 'returns', amt: '-50' },
        ]],
        [/HAVING bal < -0\.004/, () => [{ id: 'S9', bal: '-120' }]],
        [/FROM suppliers WHERE id IN/, () => [{ id: 'S9', name: 'مقدم', name_en: null, code: null }]],
      ];
      const { ds } = stubDataSource(routes);
      const party = { id: 'S1', name: 'مورد', code: 'SUP-1', paymentTerms: null, charges: 1300, payments: 400, returns: 50, outstanding: 850, overdue: 850, aging: {}, oldestDueDate: '2026-12-01', daysOverdue: 4, nextDueDate: null, nextDueAmount: 0 };
      const liquidity = {
        supplierPayables: async () => ({
          window,
          side: {
            agingDate: '2026-12-05',
            summary: { total: 730, previousTotal: 500, openBalance: 850, creditBalances: -120, overdue: 850, notDue: 0, overduePct: 100, partiesWithBalance: 1, overdueParties: 1, settled: 400, previousSettled: 0, dueWindows: {} },
            aging: { current: 0, d1_30: 850, d31_60: 0, d61_90: 0, d90_plus: 0 },
            trend: [],
            parties: [party],
          },
        }),
      } as unknown as FinancialCenterLiquidityService;
      const r = await new PurchaseDashboardService(ds, ledger, liquidity).payables(q(), null);
      expect(r.composition.map((c) => c.source)).toEqual(['purchases', 'manufacturing', 'returns', 'payments']);
      expect(r.composition.reduce((s, c) => s + c.amount, 0)).toBe(850);
      expect(r.advances).toEqual([{ supplierId: 'S9', name: 'مقدم', nameEn: null, amount: 120 }]);
      expect(r.summary.suppliersWithoutTerms).toBe(1);
      expect(r.summary.outstanding).toEqual({ value: 730, previous: 500, difference: 230, changePct: 46 });
      expect(r.rows[0]).toMatchObject({ supplierId: 'S1', status: 'overdue' });
    });
  });
});

describe('PurchaseItemsService', () => {
  it('never adds up quantities of different units and matches returns by unit', async () => {
    const routes: Route[] = [
      [/FROM purchase_invoice_items ii JOIN purchase_invoices pi[\s\S]*GROUP BY k, ii\.unit_id/, () => [
        { k: 'P1', pid: 'P1', uid: 'U-M', un: 'متر', nm: 'قماش', code: 'C1', cat: 'CAT', qty: '10', val: '1500', n: '2', s: '2' },
        { k: 'P1', pid: 'P1', uid: 'U-R', un: 'رول', nm: 'قماش', code: 'C1', cat: 'CAT', qty: '2', val: '5000', n: '1', s: '1' },
      ]],
      [/GROUP BY k, ri\.unit_id/, () => [{ k: 'P1', uid: 'U-M', qty: '1', val: '150' }]],
      [/GROUP BY p\.category_id/, (_s, p) => (current(p) ? [{ c: 'CAT', val: '6500', n: '1' }] : [])],
      // price history of P1 in metres: 140 (A) then 150 (B)
      [/ii\.quantity qty, ii\.net_before_tax val\s+FROM purchase_invoice_items ii JOIN purchase_invoices pi ON pi\.id = ii\.purchase_invoice_id\s+WHERE/, () => [
        { k: 'P1', uid: 'U-M', inv: 'PI-1', d: '2026-11-01', qty: '5', val: '700' },
        { k: 'P1', uid: 'U-M', inv: 'PI-2', d: '2026-12-10', qty: '10', val: '1500' },
        { k: 'P1', uid: 'U-R', inv: 'PI-3', d: '2026-12-11', qty: '2', val: '5000' },
      ]],
      [/FROM product_categories/, () => [{ id: 'CAT', name: 'خامات', name_en: 'Materials' }]],
      [/FROM products WHERE id IN/, () => [{ id: 'P1', name: 'قماش', name_en: 'Fabric', code: 'C1', t: 'raw_material' }]],
    ];
    const { ds } = stubDataSource(routes);
    const r = await new PurchaseItemsService(ds, ledger).products(q(), null);
    expect(r.rows).toHaveLength(2);
    const roll = r.rows.find((x) => x.unitName === 'رول')!;
    const metre = r.rows.find((x) => x.unitName === 'متر')!;
    expect(roll).toMatchObject({ quantity: 2, value: 5000, averagePrice: 2500, returnedQty: 0, lastPrice: 2500, previousPrice: null, priceChangePct: null });
    expect(metre).toMatchObject({ quantity: 10, value: 1500, returnedQty: 1, returnedValue: 150, lastPrice: 150, previousPrice: 140, priceChangePct: 7.14 });
    expect(r.summary).toMatchObject({ value: 6500, products: 1, priceIncreases: 1 });
    expect(r.categories[0]).toMatchObject({ categoryId: 'CAT', name: 'خامات', value: 6500, sharePct: 100 });
  });
});
