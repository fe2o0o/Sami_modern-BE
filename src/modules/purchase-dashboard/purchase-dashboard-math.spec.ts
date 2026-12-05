import { calendarWindows, compareValues, concentration, last12Months, likeForLike, priceChange, purchaseTotals, spendingSpikes, supplierPaymentStatus } from './purchase-dashboard-math';

describe('purchase dashboard math', () => {
  it('net purchases = gross − returns; average and return rate over gross', () => {
    const t = purchaseTotals({ gross: 264000, returns: 26400, invoiceCount: 3 });
    expect(t.net).toBe(237600);
    expect(t.averageInvoice).toBe(88000);
    expect(t.returnRate).toBe(10);
  });

  it('has no average or return rate without purchases', () => {
    const t = purchaseTotals({ gross: 0, returns: 100, invoiceCount: 0 });
    expect(t).toMatchObject({ net: -100, averageInvoice: null, returnRate: null });
  });

  it('compares with the previous value (absolute and %)', () => {
    expect(compareValues(120, 100)).toEqual({ value: 120, previous: 100, difference: 20, changePct: 20 });
    expect(compareValues(50, 0)).toMatchObject({ difference: 50, changePct: null });
    expect(compareValues(50, null)).toMatchObject({ previous: null, difference: null, changePct: null });
  });

  it('builds month / quarter / year windows and their predecessors', () => {
    const [m, q, y] = calendarWindows('2026-12-05');
    expect(m).toEqual({ key: 'month', current: { from: '2026-12-01', to: '2026-12-31' }, previous: { from: '2026-11-01', to: '2026-11-30' } });
    expect(q).toEqual({ key: 'quarter', current: { from: '2026-10-01', to: '2026-12-31' }, previous: { from: '2026-07-01', to: '2026-09-30' } });
    expect(y.previous).toEqual({ from: '2025-01-01', to: '2025-12-31' });
    const [m1, q1] = calendarWindows('2026-02-10');
    expect(m1.previous).toEqual({ from: '2026-01-01', to: '2026-01-31' });
    expect(q1.previous).toEqual({ from: '2025-10-01', to: '2025-12-31' });
    expect(calendarWindows('2024-03-01')[0].previous.to).toBe('2024-02-29');
  });

  it('compares a partial period with the same days of the previous one', () => {
    const [m, q] = calendarWindows('2026-12-05');
    expect(likeForLike(m, '2026-12-05')).toEqual({ current: { from: '2026-12-01', to: '2026-12-05' }, previous: { from: '2026-11-01', to: '2026-11-05' }, complete: false });
    expect(likeForLike(q, '2026-12-05').previous).toEqual({ from: '2026-07-01', to: '2026-09-04' });
    // a 31-day month after a 30-day one: the previous window stops at its own end
    const [m2] = calendarWindows('2026-12-31');
    expect(likeForLike(m2, '2026-12-31')).toMatchObject({ previous: { from: '2026-11-01', to: '2026-11-30' }, complete: true });
  });

  it('lists the 12 months up to a date', () => {
    const ms = last12Months('2026-03-15');
    expect(ms).toHaveLength(12);
    expect(ms[0]).toBe('2025-04');
    expect(ms[11]).toBe('2026-03');
  });

  describe('spending spikes', () => {
    const month = (i: number, amount: number) => ({ month: `2026-${String(i).padStart(2, '0')}`, amount });
    it('flags a month above 1.5× the median of earlier months', () => {
      const s = [100, 120, 90, 110, 100, 105, 300].map((a, i) => month(i + 1, a));
      expect(spendingSpikes(s)).toEqual([{ month: '2026-07', amount: 300, baseline: 102.5, ratio: 2.93 }]);
    });
    it('flags nothing without enough history', () => {
      expect(spendingSpikes([100, 900, 50].map((a, i) => month(i + 1, a)))).toEqual([]);
    });
  });

  describe('price change', () => {
    it('compares the last purchase with the last one on an earlier invoice', () => {
      const r = priceChange([
        { invoiceId: 'A', date: '2026-10-01', unitPrice: 100 },
        { invoiceId: 'B', date: '2026-11-01', unitPrice: 110 },
        { invoiceId: 'B', date: '2026-11-01', unitPrice: 110 },
        { invoiceId: 'C', date: '2026-12-01', unitPrice: 121 },
      ]);
      expect(r).toEqual({ last: 121, lastDate: '2026-12-01', previous: 110, previousDate: '2026-11-01', changePct: 10 });
    });
    it('shows no change with a single purchase', () => {
      const r = priceChange([
        { invoiceId: 'A', date: '2026-11-15', unitPrice: 45000 },
        { invoiceId: 'A', date: '2026-11-15', unitPrice: 40000 },
      ]);
      expect(r.previous).toBeNull();
      expect(r.changePct).toBeNull();
    });
  });

  it('classifies supplier payment status', () => {
    expect(supplierPaymentStatus(0, 0)).toBe('settled');
    expect(supplierPaymentStatus(500, 0)).toBe('notDue');
    expect(supplierPaymentStatus(500, 200)).toBe('overdue');
    expect(supplierPaymentStatus(-50, 0)).toBe('advance');
  });

  it('measures supplier concentration', () => {
    expect(concentration([600, 300, 100, 0])).toEqual({ top1Pct: 60, top3Pct: 100 });
    expect(concentration([0])).toEqual({ top1Pct: null, top3Pct: null });
  });
});
