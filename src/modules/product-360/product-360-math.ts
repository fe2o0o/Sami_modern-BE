/**
 * Pure rules of the Product 360° page — how raw stock movements become the
 * quantities on the page. No database here, so every rule is unit-tested.
 *
 * Stock movements are append-only: a reversal writes the opposite row (the
 * same movement type, the other direction), so each figure below is a NET of
 * its rows and reversed documents cancel themselves out.
 */
export const round3 = (v: number): number => Math.round((v + Number.EPSILON) * 1000) / 1000;
export const round2 = (v: number): number => Math.round((v + Number.EPSILON) * 100) / 100;

/** One aggregated group of movements (SUM of quantity / value per group). */
export interface MovementGroup {
  movementType: string;
  direction: 'in' | 'out';
  sourceType: string | null;
  /** A `manufacturing` row whose order makes THIS product (finished goods), not a component. */
  ownOrder: boolean;
  quantity: number;
  value: number;
}

export interface Flows {
  opening: number;
  /** Received from posted purchase invoices, net of invoice reversals. */
  purchased: number;
  /** Sent back to suppliers (purchase returns), net of return reversals. */
  purchaseReturns: number;
  /** Finished goods received from production of THIS product, net of production reversals. */
  manufactured: number;
  /** Issued as a component into other products' production, net of reversals / returned material. */
  consumed: number;
  /** purchased + manufactured: every unit that entered the company from outside stock. */
  received: number;
  /** Issued to customers (delivery notes + quick sales), net of delivery reversals. */
  delivered: number;
  /** Put back into stock by sales returns, net of return reversals. */
  salesReturns: number;
  transfersIn: number;
  transfersOut: number;
  adjustmentsIn: number;
  adjustmentsOut: number;
  /** Σ in − Σ out of every row: the change of the stock balance over the period. */
  netChange: number;
}

const ZERO: Flows = {
  opening: 0, purchased: 0, purchaseReturns: 0, manufactured: 0, consumed: 0, received: 0, delivered: 0,
  salesReturns: 0, transfersIn: 0, transfersOut: 0, adjustmentsIn: 0, adjustmentsOut: 0, netChange: 0,
};

/** Classify movement groups of one product into the page's quantities. */
export function classifyFlows(groups: MovementGroup[]): Flows {
  const f: Flows = { ...ZERO };
  for (const g of groups) {
    const q = Number(g.quantity) || 0;
    const s = g.direction === 'in' ? q : -q; // signed: + into stock
    f.netChange += s;
    switch (g.movementType) {
      case 'opening':
      case 'opening_reversal':
        f.opening += s;
        break;
      case 'purchase':
        f.purchased += s;
        break;
      case 'purchase_return':
        // a purchase INVOICE reversal is written as purchase_return OUT with the invoice as source
        if (g.sourceType === 'purchase_invoice') f.purchased += s;
        else f.purchaseReturns -= s;
        break;
      case 'manufacturing':
        if (g.sourceType === 'manufacturing' && g.ownOrder) f.manufactured += s;
        else if (g.sourceType === 'manufacturing') f.consumed -= s;
        // sales_return: made-to-order units released to / held from regular stock — out + in, no net effect
        break;
      case 'sale':
      case 'sale_reversal':
        f.delivered -= s;
        break;
      case 'sale_return':
        f.salesReturns += s;
        break;
      case 'transfer':
        if (s > 0) f.transfersIn += s;
        else f.transfersOut -= s;
        break;
      case 'adjustment':
        if (s > 0) f.adjustmentsIn += s;
        else f.adjustmentsOut -= s;
        break;
    }
  }
  f.received = f.purchased + f.manufactured;
  for (const k of Object.keys(f) as (keyof Flows)[]) f[k] = round3(f[k]);
  return f;
}

export type MovementClass = 'active' | 'slow' | 'non_moving' | 'no_stock';

/**
 * Movement status of a product from its last OUT movement (sale, delivery,
 * consumption) — approved thresholds: 90 days = slow, 180 days = non-moving.
 */
export function movementClass(onHand: number, daysSinceLastOut: number | null): MovementClass {
  if (onHand <= 0.0005) return 'no_stock';
  if (daysSinceLastOut == null || daysSinceLastOut >= 180) return 'non_moving';
  if (daysSinceLastOut >= 90) return 'slow';
  return 'active';
}

/** Days the stock lasts at the average daily outflow of the last `windowDays` (null = no outflow). */
export function coverDays(onHand: number, outflow: number, windowDays: number): number | null {
  if (outflow <= 0.0005 || windowDays <= 0) return null;
  return Math.round(onHand / (outflow / windowDays));
}
