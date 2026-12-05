import { abcClasses, agingBucket, averageInventory, bucketEnd, coverageDays, reorderSuggestion, runningAt, share, stockStatus, turnover, valueSeries } from './inventory-dashboard-math';

const T = (min = 0, max = 0, reorderPoint = 0) => ({ min, max, reorderPoint });

describe('inventory dashboard math', () => {
  describe('stockStatus', () => {
    it('flags a negative balance before anything else', () => {
      expect(stockStatus(-1, 0, T(5))).toBe('negative');
    });
    it('is out when nothing is available, even with stock on hand that is all reserved', () => {
      expect(stockStatus(0, 0, T())).toBe('out');
      expect(stockStatus(4, 4, T())).toBe('out');
      expect(stockStatus(4, 6, T())).toBe('out'); // over-reserved
    });
    it('is critical at or below the minimum, judged on available stock', () => {
      expect(stockStatus(10, 7, T(3))).toBe('critical'); // available 3
      expect(stockStatus(10, 6, T(3))).toBe('ok'); // available 4 > minimum 3
    });
    it('uses the reorder point for low stock, or the minimum when no reorder point is set', () => {
      expect(stockStatus(8, 0, T(2, 0, 10))).toBe('low');
      expect(stockStatus(11, 0, T(2, 0, 10))).toBe('ok');
      expect(stockStatus(3, 0, T(3))).toBe('critical');
      expect(stockStatus(4, 0, T(3))).toBe('ok');
    });
    it('is over when the PHYSICAL on-hand exceeds the maximum', () => {
      expect(stockStatus(21, 5, T(0, 20))).toBe('over');
      expect(stockStatus(20, 0, T(0, 20))).toBe('ok');
    });
    it('ignores thresholds that are not set', () => {
      expect(stockStatus(1, 0, T())).toBe('ok');
    });
  });

  describe('bucketEnd', () => {
    it('ends days, Saturday weeks and months', () => {
      expect(bucketEnd('2026-03-14', 'day')).toBe('2026-03-14');
      expect(bucketEnd('2026-03-14', 'week')).toBe('2026-03-20');
      expect(bucketEnd('2026-02', 'month')).toBe('2026-02-28');
      expect(bucketEnd('2024-02', 'month')).toBe('2024-02-29');
      expect(bucketEnd('2026-12', 'month')).toBe('2026-12-31');
    });
  });

  describe('runningAt / valueSeries', () => {
    const deltas = [
      { d: '2026-01-20', v: 50 },
      { d: '2026-01-05', v: 100 },
      { d: '2026-02-10', v: -30 },
    ];
    it('adds every delta on or before each date to the opening value', () => {
      expect(runningAt(1000, deltas, ['2026-01-04', '2026-01-05', '2026-01-31', '2026-02-28'])).toEqual([1000, 1100, 1150, 1120]);
    });
    it('gives the value at each bucket end, clipped to the period end and empty after today', () => {
      const keys = ['2026-01', '2026-02', '2026-03'];
      expect(valueSeries(1000, deltas, keys, 'month', '2026-03-31', '2026-02-15')).toEqual([1150, 1120, null]);
      // period ending mid-February: February's point is the period end
      expect(valueSeries(1000, deltas, keys.slice(0, 2), 'month', '2026-02-05', '2026-02-05')).toEqual([1150, 1150]);
    });
  });

  describe('averageInventory', () => {
    it('averages the start value, each month end inside the period and the end value', () => {
      // start 1000; Jan 31 → 1150; Feb 28 (end) → 1120
      const r = averageInventory(1000, [
        { d: '2026-01-05', v: 100 },
        { d: '2026-01-20', v: 50 },
        { d: '2026-02-10', v: -30 },
      ], '2026-01-01', '2026-02-28');
      expect(r.points).toBe(3);
      expect(r.average).toBeCloseTo((1000 + 1150 + 1120) / 3, 2);
    });
    it('uses only the start and the end for a period inside one month', () => {
      const r = averageInventory(500, [{ d: '2026-03-10', v: 100 }], '2026-03-01', '2026-03-20');
      expect(r).toEqual({ average: 550, points: 2 });
    });
  });

  describe('turnover', () => {
    it('is COGS ÷ average inventory, with DIO = days ÷ turnover', () => {
      expect(turnover(3000, 1500, 90)).toEqual({ turnover: 2, dio: 45 });
    });
    it('has no DIO when nothing was sold, and no turnover without inventory', () => {
      expect(turnover(0, 1500, 30)).toEqual({ turnover: 0, dio: null });
      expect(turnover(500, 0, 30)).toEqual({ turnover: null, dio: null });
    });
  });

  it('share is null for a zero total', () => {
    expect(share(25, 100)).toBe(25);
    expect(share(5, 0)).toBeNull();
  });
});

describe('abcClasses', () => {
  it('keeps the item that crosses a line in the class it started in', () => {
    const m = abcClasses([
      { id: 'a', value: 70 },
      { id: 'b', value: 20 },
      { id: 'c', value: 6 },
      { id: 'd', value: 4 },
      { id: 'z', value: 0 },
    ]);
    expect(m.get('a')).toEqual({ cls: 'A', cumulative: 70 });
    expect(m.get('b')).toEqual({ cls: 'A', cumulative: 90 }); // starts at 70% < 80%
    expect(m.get('c')).toEqual({ cls: 'B', cumulative: 96 }); // starts at 90%
    expect(m.get('d')).toEqual({ cls: 'C', cumulative: 100 }); // starts at 96%
    expect(m.get('z')).toEqual({ cls: 'C', cumulative: null });
  });
});

describe('agingBucket', () => {
  it.each([
    [null, 'unknown'],
    [0, 'd0_30'],
    [30, 'd0_30'],
    [31, 'd31_90'],
    [90, 'd31_90'],
    [180, 'd91_180'],
    [365, 'd181_365'],
    [366, 'd365_plus'],
  ])('%s days → %s', (days, bucket) => {
    expect(agingBucket(days as number | null)).toBe(bucket);
  });
});

describe('coverageDays', () => {
  it('divides available stock by daily usage', () => expect(coverageDays(30, 2)).toBe(15));
  it('is null without usage or stock', () => {
    expect(coverageDays(30, 0)).toBeNull();
    expect(coverageDays(0, 2)).toBeNull();
  });
});

describe('reorderSuggestion', () => {
  it('fills up to the maximum when one is set', () => {
    expect(reorderSuggestion({ available: 3, min: 5, reorderPoint: 8, max: 20, dailyUsage: 1 })).toEqual({ quantity: 17, basis: 'max' });
  });
  it('treats negative availability as zero', () => {
    expect(reorderSuggestion({ available: -4, min: 0, reorderPoint: 0, max: 10, dailyUsage: 0 })).toEqual({ quantity: 10, basis: 'max' });
  });
  it('otherwise aims at the reorder point plus 30 days of usage', () => {
    expect(reorderSuggestion({ available: 2, min: 5, reorderPoint: 8, max: 0, dailyUsage: 0.5 })).toEqual({ quantity: 21, basis: 'reorder_point' });
  });
  it('falls back to the minimum when no reorder point is set', () => {
    expect(reorderSuggestion({ available: 1, min: 5, reorderPoint: 0, max: 0, dailyUsage: 0 })).toEqual({ quantity: 4, basis: 'reorder_point' });
  });
  it('is null with nothing to aim at or nothing needed', () => {
    expect(reorderSuggestion({ available: 1, min: 0, reorderPoint: 0, max: 0, dailyUsage: 0 })).toBeNull();
    expect(reorderSuggestion({ available: 25, min: 5, reorderPoint: 0, max: 20, dailyUsage: 1 })).toBeNull();
  });
});
