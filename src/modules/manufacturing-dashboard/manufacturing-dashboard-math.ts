/**
 * Pure rules behind the manufacturing dashboard (no I/O — unit tested). Money
 * is rounded to 2 decimals and quantities to 3, like the manufacturing module.
 */
import { EPS, daysBetween, round2 } from '../financial-center/financial-center-math';
import { compareValues } from '../purchase-dashboard/purchase-dashboard-math';

export { EPS, compareValues, daysBetween, round2 };

export const round3 = (v: number): number => Math.round((v + Number.EPSILON) * 1000) / 1000;

/** % of `part` in `whole`, null when there is nothing to divide by. */
export function rate(part: number, whole: number): number | null {
  return whole > 0 ? round2((part / whole) * 100) : null;
}

/** Mean of the values, null for none (1 decimal — used for days). */
export function mean(values: number[]): number | null {
  if (!values.length) return null;
  return Math.round((values.reduce((s, v) => s + v, 0) / values.length) * 10) / 10;
}

/** Days an open order is past its promised date (0 when not late or no date). */
export function daysLate(deliveryDate: string | null, today: string): number {
  if (!deliveryDate || deliveryDate >= today) return 0;
  return daysBetween(deliveryDate, today);
}

/** Production made by (or before) the promised date. Null when the order has no date. */
export function onTime(productionDate: string, deliveryDate: string | null): boolean | null {
  return deliveryDate ? productionDate <= deliveryDate : null;
}

/** Quantities kept per unit of measure — never added across units. */
export class UnitTotals {
  private readonly map = new Map<string, number>();

  add(unitId: string | null, qty: number): void {
    const k = unitId ?? '';
    this.map.set(k, (this.map.get(k) ?? 0) + qty);
  }

  get(unitId: string | null): number {
    return round3(this.map.get(unitId ?? '') ?? 0);
  }

  keys(): (string | null)[] {
    return [...this.map.keys()].map((k) => (k === '' ? null : k));
  }

  get size(): number {
    return this.map.size;
  }
}

/** The four actual-cost parts stored on a produced order. */
export interface OrderCostParts {
  totalCost: number;
  fee: number;
  directMaterial: number;
  labor: number;
  external: boolean;
}

export interface CostBreakdown {
  stockMaterials: number;
  directMaterials: number;
  factoryFees: number;
  internalFees: number;
  labor: number;
}

export const emptyBreakdown = (): CostBreakdown => ({ stockMaterials: 0, directMaterials: 0, factoryFees: 0, internalFees: 0, labor: 0 });

/**
 * Add one produced order's actual cost to the breakdown (`sign` −1 for a
 * production reversal). Materials from stock = total − fee − direct material −
 * labour (the components issued, at the cost they left the warehouse); a fee
 * is a factory's when the order has a factory supplier, else an internal fee.
 */
export function addCost(b: CostBreakdown, o: OrderCostParts, sign = 1): void {
  const stock = o.totalCost - o.fee - o.directMaterial - o.labor;
  b.stockMaterials += sign * stock;
  b.directMaterials += sign * o.directMaterial;
  if (o.external) b.factoryFees += sign * o.fee;
  else b.internalFees += sign * o.fee;
  b.labor += sign * o.labor;
}

export function roundBreakdown(b: CostBreakdown): CostBreakdown {
  return {
    stockMaterials: round2(b.stockMaterials),
    directMaterials: round2(b.directMaterials),
    factoryFees: round2(b.factoryFees),
    internalFees: round2(b.internalFees),
    labor: round2(b.labor),
  };
}

export interface VarianceInput {
  id?: unknown;
  orderNumber?: unknown;
  productId?: unknown;
  productName?: unknown;
  productNameEn?: unknown;
  totalCost?: unknown;
  estimated?: unknown;
  productionDate?: unknown;
}

const s2 = (v: unknown): string | null => (v == null || v === '' ? null : String(v));

/**
 * Estimated (snapshotted at production) vs actual cost of the produced orders.
 * Only orders that carry a snapshot are compared; the rest are counted apart.
 * Positive difference = actual above the estimate (over budget).
 */
export function costVariance(rows: VarianceInput[], top = 10) {
  const withEst = rows.filter((r) => r.estimated != null);
  let estimated = 0;
  let actual = 0;
  let over = 0;
  let under = 0;
  const list = withEst.map((r) => {
    const e = round2(Number(r.estimated) || 0);
    const a = round2(Number(r.totalCost) || 0);
    const d = round2(a - e);
    estimated += e;
    actual += a;
    if (d > 0.005) over++;
    else if (d < -0.005) under++;
    return {
      id: String(r.id),
      orderNumber: s2(r.orderNumber),
      productId: s2(r.productId),
      productName: s2(r.productName),
      productNameEn: s2(r.productNameEn),
      productionDate: s2(r.productionDate),
      estimated: e,
      actual: a,
      difference: d,
      differencePct: e > 0 ? Math.round((d / e) * 10000) / 100 : null,
    };
  });
  estimated = round2(estimated);
  actual = round2(actual);
  const difference = round2(actual - estimated);
  return {
    producedOrders: rows.length,
    withEstimate: withEst.length,
    estimated,
    actual,
    difference,
    differencePct: estimated > 0 ? Math.round((difference / estimated) * 10000) / 100 : null,
    overCount: over,
    underCount: under,
    onTargetCount: withEst.length - over - under,
    orders: list.sort((a, b) => Math.abs(b.difference) - Math.abs(a.difference)).slice(0, top),
  };
}
