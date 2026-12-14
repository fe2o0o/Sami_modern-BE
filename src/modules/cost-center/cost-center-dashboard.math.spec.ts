import {
  CenterNode,
  completeness,
  isUnusualIncrease,
  rollUp,
  showsProfit,
  splitMovement,
  subtree,
  Totals,
} from './cost-center-dashboard.math';

const tree: CenterNode[] = [
  { id: 'P', parentId: null, isHeader: true, type: 'production' },
  { id: 'P1', parentId: 'P', isHeader: false, type: 'production' },
  { id: 'P2', parentId: 'P', isHeader: true, type: 'production' },
  { id: 'P21', parentId: 'P2', isHeader: false, type: 'production' },
  { id: 'S', parentId: null, isHeader: false, type: 'sales' },
];

describe('cost-center dashboard math', () => {
  it('natural sides: revenue credit-normal, expense debit-normal, balance sheet ignored', () => {
    expect(splitMovement('revenue', 10, 110)).toEqual({
      revenue: 100,
      expenses: 0,
    });
    // a sales return (debit on revenue) reduces revenue
    expect(splitMovement('revenue', 30, 0)).toEqual({
      revenue: -30,
      expenses: 0,
    });
    expect(splitMovement('expense', 80, 5)).toEqual({
      revenue: 0,
      expenses: 75,
    });
    expect(splitMovement('asset', 80, 0)).toEqual({ revenue: 0, expenses: 0 });
  });

  it('a reversal nets to zero', () => {
    const post = splitMovement('expense', 100, 0);
    const reversal = splitMovement('expense', 0, 100);
    expect(post.expenses + reversal.expenses).toBe(0);
  });

  it('subtree includes the root and every descendant, once', () => {
    expect(subtree(tree, 'P').sort()).toEqual(['P', 'P1', 'P2', 'P21']);
    expect(subtree(tree, 'S')).toEqual(['S']);
  });

  it('subtree survives a corrupt cycle', () => {
    const cyc: CenterNode[] = [
      { id: 'A', parentId: 'B', isHeader: true, type: 'admin' },
      { id: 'B', parentId: 'A', isHeader: true, type: 'admin' },
    ];
    expect(subtree(cyc, 'A').sort()).toEqual(['A', 'B']);
  });

  it('headers = Σ descendants, without double counting across levels', () => {
    const own = new Map<string, Totals>([
      ['P1', { revenue: 0, expenses: 100 }],
      ['P21', { revenue: 0, expenses: 40.5 }],
      ['S', { revenue: 500, expenses: 60 }],
    ]);
    const r = rollUp(tree, own);
    expect(r.get('P2')).toEqual({ revenue: 0, expenses: 40.5 });
    expect(r.get('P')).toEqual({ revenue: 0, expenses: 140.5 });
    // Σ top-level = Σ leaves
    const top = ['P', 'S'].reduce((s, id) => s + r.get(id)!.expenses, 0);
    expect(top).toBeCloseTo(200.5, 2);
  });

  it('profit only for revenue-bearing centers (D3)', () => {
    expect(showsProfit('sales', 0)).toBe(true);
    expect(showsProfit('production', 0)).toBe(false);
    expect(showsProfit('service', 120)).toBe(true);
  });

  it('unusual increase needs ≥ 25 % AND ≥ 1,000 (D8)', () => {
    expect(isUnusualIncrease(5000, 4000)).toBe(true); // +25 %, +1,000
    expect(isUnusualIncrease(1300, 1000)).toBe(false); // +30 % but only +300
    expect(isUnusualIncrease(12000, 11000)).toBe(false); // +1,000 but only +9 %
    expect(isUnusualIncrease(5000, 0)).toBe(false); // nothing to compare with
    expect(isUnusualIncrease(5000, null)).toBe(false);
  });

  it('completeness by absolute amount; null when nothing to measure', () => {
    expect(completeness(900, 100)).toBe(90);
    expect(completeness(0, 0)).toBeNull();
    expect(completeness(0, 50)).toBe(0);
  });
});
