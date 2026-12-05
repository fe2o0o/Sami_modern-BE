import { UnitTotals, addCost, costVariance, daysLate, emptyBreakdown, mean, onTime, rate, roundBreakdown } from './manufacturing-dashboard-math';

describe('manufacturing dashboard math', () => {
  it('rate is a percentage, null without a base', () => {
    expect(rate(3, 4)).toBe(75);
    expect(rate(1, 0)).toBeNull();
  });

  it('mean rounds to one decimal, null for none', () => {
    expect(mean([1, 2, 2])).toBe(1.7);
    expect(mean([])).toBeNull();
  });

  it('daysLate counts days past the promised date only', () => {
    expect(daysLate('2026-12-01', '2026-12-05')).toBe(4);
    expect(daysLate('2026-12-05', '2026-12-05')).toBe(0);
    expect(daysLate(null, '2026-12-05')).toBe(0);
  });

  it('onTime compares the production date with the promised date', () => {
    expect(onTime('2026-12-01', '2026-12-01')).toBe(true);
    expect(onTime('2026-12-02', '2026-12-01')).toBe(false);
    expect(onTime('2026-12-02', null)).toBeNull();
  });

  it('keeps quantities apart per unit', () => {
    const t = new UnitTotals();
    t.add('pc', 2);
    t.add('m', 5.5);
    t.add('pc', 1);
    t.add(null, 1);
    expect(t.get('pc')).toBe(3);
    expect(t.get('m')).toBe(5.5);
    expect(t.get(null)).toBe(1);
    expect(t.size).toBe(3);
  });

  describe('cost breakdown', () => {
    it('splits an order into stock materials, direct material, fee and labour', () => {
      const b = emptyBreakdown();
      addCost(b, { totalCost: 10_000, fee: 3_000, directMaterial: 1_500, labor: 500, external: true });
      expect(roundBreakdown(b)).toEqual({ stockMaterials: 5_000, directMaterials: 1_500, factoryFees: 3_000, internalFees: 0, labor: 500 });
    });
    it('books an internal fee apart from a factory fee', () => {
      const b = emptyBreakdown();
      addCost(b, { totalCost: 800, fee: 200, directMaterial: 0, labor: 0, external: false });
      expect(b.internalFees).toBe(200);
      expect(b.factoryFees).toBe(0);
    });
    it('a production reversal takes the same parts back out', () => {
      const b = emptyBreakdown();
      const o = { totalCost: 35_000, fee: 35_000, directMaterial: 0, labor: 0, external: true };
      addCost(b, o);
      addCost(b, o, -1);
      expect(roundBreakdown(b)).toEqual({ stockMaterials: 0, directMaterials: 0, factoryFees: 0, internalFees: 0, labor: 0 });
    });
  });

  describe('costVariance', () => {
    it('compares only orders that carry a snapshot, positive = over the estimate', () => {
      const v = costVariance([
        { id: 'a', totalCost: '1200', estimated: '1000' },
        { id: 'b', totalCost: 900, estimated: 1000 },
        { id: 'c', totalCost: 500, estimated: 500 },
        { id: 'd', totalCost: 700, estimated: null },
      ]);
      expect(v.producedOrders).toBe(4);
      expect(v.withEstimate).toBe(3);
      expect(v.estimated).toBe(2500);
      expect(v.actual).toBe(2600);
      expect(v.difference).toBe(100);
      expect(v.differencePct).toBe(4);
      expect([v.overCount, v.underCount, v.onTargetCount]).toEqual([1, 1, 1]);
      expect(v.orders.map((o) => o.id)).toEqual(['a', 'b', 'c']);
      expect(v.orders[0]).toMatchObject({ difference: 200, differencePct: 20 });
    });

    it('has no percentage without an estimate', () => {
      const v = costVariance([{ id: 'x', totalCost: 100, estimated: 0 }, { id: 'y', totalCost: 50, estimated: null }]);
      expect(v.differencePct).toBeNull();
      expect(v.orders[0].differencePct).toBeNull();
      expect(costVariance([]).withEstimate).toBe(0);
    });
  });
});
