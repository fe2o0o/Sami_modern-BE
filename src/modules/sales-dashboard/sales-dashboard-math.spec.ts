import {
  autoGrouping,
  collectionRate,
  customerSegment,
  expectedDate,
  groupKey,
  groupKeys,
  highValueSet,
  invoiceSettlement,
  isDelayed,
  isHighReturnRate,
  productReturnRate,
  returnAgeBucket,
  salesTotals,
} from './sales-dashboard-math';

describe('sales dashboard math', () => {
  describe('grouping', () => {
    it('picks days, weeks or months by range length', () => {
      expect(autoGrouping('2026-12-01', '2026-12-31')).toBe('day');
      expect(autoGrouping('2026-10-01', '2026-12-31')).toBe('week');
      expect(autoGrouping('2026-01-01', '2026-12-31')).toBe('month');
    });

    it('weeks start on Saturday', () => {
      // 2026-12-04 is a Friday → its week started Saturday 2026-11-28
      expect(groupKey('2026-12-04', 'week')).toBe('2026-11-28');
      expect(groupKey('2026-12-05', 'week')).toBe('2026-12-05');
      expect(groupKey('2026-12-05', 'month')).toBe('2026-12');
    });

    it('lists every bucket without gaps', () => {
      expect(groupKeys('2026-12-01', '2026-12-03', 'day')).toEqual(['2026-12-01', '2026-12-02', '2026-12-03']);
      expect(groupKeys('2026-12-01', '2026-12-14', 'week')).toEqual(['2026-11-28', '2026-12-05', '2026-12-12']);
      expect(groupKeys('2026-11-15', '2027-01-10', 'month')).toEqual(['2026-11', '2026-12', '2027-01']);
    });
  });

  describe('sales totals', () => {
    it('net sales = invoiced − returns; AOV over posted invoices', () => {
      const t = salesTotals({ gross: 1100, discounts: 100, invoiced: 1000, returns: 200, invoiceCount: 4 });
      expect(t.netSales).toBe(800);
      expect(t.averageOrderValue).toBe(200);
      expect(t.returnRate).toBe(20);
    });

    it('has no AOV or return rate without invoices', () => {
      const t = salesTotals({ gross: 0, discounts: 0, invoiced: 0, returns: 50, invoiceCount: 0 });
      expect(t.netSales).toBe(-50);
      expect(t.averageOrderValue).toBeNull();
      expect(t.returnRate).toBeNull();
    });
  });

  it('collection rate can pass 100% when old debts are collected', () => {
    expect(collectionRate(500, 1000)).toBe(50);
    expect(collectionRate(1500, 1000)).toBe(150);
    expect(collectionRate(100, 0)).toBeNull();
  });

  describe('customer segments', () => {
    const base = { customerId: 'c', firstInvoiceDate: '2026-12-02', lastBeforePeriod: null, invoicesInPeriod: 1 };
    it('new = first-ever invoice in the period', () => {
      expect(customerSegment(base, '2026-12-01')).toBe('new');
    });
    it('returning = bought before and during', () => {
      expect(customerSegment({ ...base, firstInvoiceDate: '2026-05-01', lastBeforePeriod: '2026-10-01' }, '2026-12-01')).toBe('returning');
    });
    it('inactive = bought within the look-back but not in the period', () => {
      expect(customerSegment({ ...base, firstInvoiceDate: '2026-05-01', lastBeforePeriod: '2026-10-01', invoicesInPeriod: 0 }, '2026-12-01')).toBe('inactive');
      expect(customerSegment({ ...base, firstInvoiceDate: '2024-05-01', lastBeforePeriod: '2024-10-01', invoicesInPeriod: 0 }, '2026-12-01')).toBeNull();
    });
    it('high value = smallest set reaching 80% of net sales', () => {
      const s = highValueSet([
        { id: 'a', net: 500 },
        { id: 'b', net: 300 },
        { id: 'c', net: 150 },
        { id: 'd', net: 50 },
        { id: 'e', net: -20 },
      ]);
      expect([...s]).toEqual(['a', 'b']);
      expect(highValueSet([{ id: 'x', net: 0 }]).size).toBe(0);
    });
  });

  describe('deliveries', () => {
    it('falls back to the earliest promised line date', () => {
      expect(expectedDate(null, '2026-12-10')).toBe('2026-12-10');
      expect(expectedDate('2026-12-08', '2026-12-10')).toBe('2026-12-08');
      expect(expectedDate(null, null)).toBeNull();
    });
    it('is delayed only while open and past its expected date', () => {
      expect(isDelayed(true, '2026-12-01', '2026-12-04')).toBe(true);
      expect(isDelayed(false, '2026-12-01', '2026-12-04')).toBe(false);
      expect(isDelayed(true, null, '2026-12-04')).toBe(false);
      expect(isDelayed(true, '2026-12-04', '2026-12-04')).toBe(false);
    });
  });

  it('splits an invoice into paid / remaining from its open FIFO amount', () => {
    expect(invoiceSettlement(1000, 300)).toEqual({ paid: 700, returned: 0, remaining: 300 });
    expect(invoiceSettlement(1000, 0)).toEqual({ paid: 1000, returned: 0, remaining: 0 });
    expect(invoiceSettlement(1000, 1200)).toEqual({ paid: 0, returned: 0, remaining: 1000 });
  });

  it('does not count returns as payments', () => {
    // 90,000 credit invoice, 30,000 returned, 50,000 still open → 10,000 paid
    expect(invoiceSettlement(90000, 50000, 30000)).toEqual({ paid: 10000, returned: 30000, remaining: 50000 });
    // fully returned
    expect(invoiceSettlement(1000, 0, 1000)).toEqual({ paid: 0, returned: 1000, remaining: 0 });
  });

  describe('returns', () => {
    it('product return rate = returned ÷ sold quantity of the period (null when nothing sold)', () => {
      expect(productReturnRate(2, 8)).toBe(25);
      expect(productReturnRate(3, 2)).toBe(150);
      expect(productReturnRate(1, 0)).toBeNull();
    });

    it('flags a high rate only from 10% of at least 5 sold', () => {
      expect(isHighReturnRate(1, 10)).toBe(true);
      expect(isHighReturnRate(1, 11)).toBe(false);
      expect(isHighReturnRate(1, 4)).toBe(false); // 25% but too few sold
      expect(isHighReturnRate(1, 0)).toBe(false);
    });

    it('buckets the days from invoice to return', () => {
      expect([0, 7, 8, 30, 31, 90, 91].map(returnAgeBucket)).toEqual(['0-7', '0-7', '8-30', '8-30', '31-90', '31-90', '90+']);
    });
  });
});
