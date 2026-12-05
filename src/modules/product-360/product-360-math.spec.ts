import { MovementGroup, classifyFlows, coverDays, movementClass } from './product-360-math';

const g = (movementType: string, direction: 'in' | 'out', quantity: number, sourceType: string | null = null, ownOrder = false): MovementGroup => ({
  movementType, direction, sourceType, ownOrder, quantity, value: 0,
});

describe('classifyFlows', () => {
  it('nets purchases with invoice reversals and keeps returns apart', () => {
    const f = classifyFlows([
      g('purchase', 'in', 10, 'purchase_invoice'),
      g('purchase_return', 'out', 4, 'purchase_invoice'), // invoice reversed
      g('purchase_return', 'out', 2, 'purchase_return'), // returned to supplier
      g('purchase_return', 'in', 1, 'purchase_return'), // that return reversed
    ]);
    expect(f.purchased).toBe(6);
    expect(f.purchaseReturns).toBe(1);
    expect(f.netChange).toBe(5);
  });

  it('separates finished-goods receipts from component consumption and ignores MTO reclasses', () => {
    const f = classifyFlows([
      g('manufacturing', 'in', 5, 'manufacturing', true),
      g('manufacturing', 'out', 1, 'manufacturing', true), // production reversed
      g('manufacturing', 'out', 8, 'manufacturing', false), // used in another product
      g('manufacturing', 'in', 3, 'manufacturing', false), // components given back
      g('manufacturing', 'out', 2, 'sales_return'),
      g('manufacturing', 'in', 2, 'sales_return'),
    ]);
    expect(f.manufactured).toBe(4);
    expect(f.consumed).toBe(5);
    expect(f.received).toBe(4);
    expect(f.netChange).toBe(-1);
  });

  it('nets deliveries with reversals, counts sales returns, splits transfers and adjustments', () => {
    const f = classifyFlows([
      g('sale', 'out', 7, 'sales_delivery'),
      g('sale_reversal', 'in', 2, 'sales_delivery'),
      g('sale_return', 'in', 1, 'sales_return'),
      g('transfer', 'in', 3, 'stock_transfer'),
      g('transfer', 'out', 3, 'stock_transfer'),
      g('adjustment', 'in', 2),
      g('adjustment', 'out', 1),
      g('opening', 'in', 20, 'opening_balance'),
    ]);
    expect(f.delivered).toBe(5);
    expect(f.salesReturns).toBe(1);
    expect([f.transfersIn, f.transfersOut]).toEqual([3, 3]);
    expect([f.adjustmentsIn, f.adjustmentsOut]).toEqual([2, 1]);
    expect(f.opening).toBe(20);
    expect(f.netChange).toBe(17);
  });
});

describe('movement status', () => {
  it('uses the approved 90 / 180 day thresholds', () => {
    expect(movementClass(0, 10)).toBe('no_stock');
    expect(movementClass(5, 30)).toBe('active');
    expect(movementClass(5, 90)).toBe('slow');
    expect(movementClass(5, 180)).toBe('non_moving');
    expect(movementClass(5, null)).toBe('non_moving');
  });

  it('computes stock cover from the average daily outflow', () => {
    expect(coverDays(30, 90, 90)).toBe(30);
    expect(coverDays(30, 0, 90)).toBeNull();
  });
});
