/**
 * Pure rules behind the inventory dashboard (no I/O — unit tested). Money is
 * rounded to 2 decimals and quantities to 3, like the stock module.
 */
import { EPS, daysBetween, round2, shiftIso } from '../financial-center/financial-center-math';
import { compareValues } from '../purchase-dashboard/purchase-dashboard-math';
import { movementClass } from '../product-360/product-360-math';
import type { MovementClass } from '../product-360/product-360-math';
import type { Grouping } from '../sales-dashboard/sales-dashboard-math';
import type { StockStatus } from './dto/inventory-dashboard-query.dto';

export { EPS, compareValues, daysBetween, movementClass, round2, shiftIso };
export type { MovementClass };

/** Quantities below this are zero (stock quantities have 3 decimals). */
export const QTY_EPS = 0.0005;
export const round3 = (v: number): number => Math.round((v + Number.EPSILON) * 1000) / 1000;

export interface Thresholds {
  min: number;
  max: number;
  reorderPoint: number;
}

/**
 * Status of one stock unit (a product in a warehouse, or a product's total).
 * Judged on AVAILABLE stock (on-hand − reserved; made-to-order units are not
 * for sale and are never part of on-hand here), except overstock, which is
 * physical (on-hand above the maximum). First match wins:
 *  negative → out (nothing available) → critical (≤ minimum) →
 *  low (≤ reorder point, or ≤ minimum when no reorder point is set) → over → ok.
 * Mirrored by `STOCK_STATUS_SQL` — keep both in step.
 */
export function stockStatus(onHand: number, reserved: number, t: Thresholds): StockStatus {
  if (onHand < -QTY_EPS) return 'negative';
  const available = onHand - Math.max(0, reserved);
  if (available <= QTY_EPS) return 'out';
  if (t.min > 0 && available <= t.min + QTY_EPS) return 'critical';
  const reorder = t.reorderPoint > 0 ? t.reorderPoint : t.min;
  if (reorder > 0 && available <= reorder + QTY_EPS) return 'low';
  if (t.max > 0 && onHand > t.max + QTY_EPS) return 'over';
  return 'ok';
}

/** Last day of the bucket that starts at `key` (day, Saturday-week or YYYY-MM month). */
export function bucketEnd(key: string, g: Grouping): string {
  if (g === 'day') return key;
  if (g === 'week') return shiftIso(key, 6);
  const [y, m] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

export interface DayDelta {
  d: string;
  v: number;
}

/**
 * Running total at chosen dates: `opening` (everything before the first date)
 * plus every delta dated on or before each date. Dates must be ascending.
 */
export function runningAt(opening: number, deltas: DayDelta[], dates: string[]): number[] {
  const sorted = [...deltas].sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0));
  let i = 0;
  let acc = opening;
  return dates.map((date) => {
    while (i < sorted.length && sorted[i].d <= date) acc += sorted[i++].v;
    return round2(acc);
  });
}

/**
 * Stock value at the end of each trend bucket. A bucket's end is clipped to the
 * period end; buckets that start after `asOf` (today) have no value yet (null).
 */
export function valueSeries(opening: number, deltas: DayDelta[], keys: string[], g: Grouping, to: string, asOf: string): (number | null)[] {
  const ends = keys.map((k) => {
    const end = bucketEnd(k, g);
    const clipped = end < to ? end : to;
    return clipped < asOf ? clipped : asOf;
  });
  const values = runningAt(opening, deltas, ends);
  return keys.map((k, i) => (k > asOf ? null : values[i]));
}

/**
 * Average inventory value over [from, end]: the mean of the value at the start
 * (the day before `from`), at every month end inside the period, and at `end`.
 */
export function averageInventory(opening: number, deltas: DayDelta[], from: string, end: string): { average: number; points: number } {
  const dates: string[] = [];
  let cur = from;
  let guard = 0;
  while (guard++ < 400) {
    const monthEnd = bucketEnd(cur.slice(0, 7), 'month');
    if (monthEnd >= end) break;
    dates.push(monthEnd);
    cur = shiftIso(monthEnd, 1);
  }
  dates.push(end);
  const values = [opening, ...runningAt(opening, deltas, dates)];
  return { average: round2(values.reduce((s, v) => s + v, 0) / values.length), points: values.length };
}

/**
 * Inventory turnover for a period = COGS ÷ average inventory value (not
 * annualised), and days inventory outstanding = days ÷ turnover. Null when the
 * average inventory is ~0 (nothing to turn) or nothing was sold (DIO).
 */
export function turnover(cogs: number, averageValue: number, days: number): { turnover: number | null; dio: number | null } {
  if (averageValue <= EPS) return { turnover: null, dio: null };
  const t = cogs / averageValue;
  return { turnover: round2(t), dio: t > 1e-9 && days > 0 ? Math.round(days / t) : null };
}

/** Share of a total in % (null when the total is ~0). */
export function share(value: number, total: number): number | null {
  return Math.abs(total) >= EPS ? round2((value / total) * 100) : null;
}

/** Days of history behind consumption rates (reorder estimates, coverage). */
export const USAGE_WINDOW_DAYS = 90;
/** Days of consumption added to the reorder point when no maximum is set (decision 4). */
export const REORDER_COVER_DAYS = 30;

export type AbcClass = 'A' | 'B' | 'C';

/**
 * ABC (Pareto) classes by value: largest first, A while the cumulative share
 * before the item is under 80%, B under 95%, C for the rest — so the item that
 * crosses a line still belongs to the class it started in. Zero or negative
 * values are always C. Returns the class and cumulative share (%) per id.
 */
export function abcClasses(rows: { id: string; value: number }[]): Map<string, { cls: AbcClass; cumulative: number | null }> {
  const out = new Map<string, { cls: AbcClass; cumulative: number | null }>();
  const positive = rows.filter((r) => r.value > EPS).sort((a, b) => b.value - a.value);
  const total = positive.reduce((s, r) => s + r.value, 0);
  let before = 0;
  for (const r of positive) {
    const startShare = total > 0 ? (before / total) * 100 : 100;
    before += r.value;
    out.set(r.id, { cls: startShare < 80 ? 'A' : startShare < 95 ? 'B' : 'C', cumulative: total > 0 ? round2((before / total) * 100) : null });
  }
  for (const r of rows) if (!out.has(r.id)) out.set(r.id, { cls: 'C', cumulative: null });
  return out;
}

export const AGING_BUCKETS = ['d0_30', 'd31_90', 'd91_180', 'd181_365', 'd365_plus', 'unknown'] as const;
export type AgingBucket = (typeof AGING_BUCKETS)[number];

/** Aging bucket of stock by days since its clock date (null = no dated movement). */
export function agingBucket(days: number | null): AgingBucket {
  if (days == null) return 'unknown';
  if (days <= 30) return 'd0_30';
  if (days <= 90) return 'd31_90';
  if (days <= 180) return 'd91_180';
  if (days <= 365) return 'd181_365';
  return 'd365_plus';
}

/** Days the available stock lasts at a daily usage (null = no usage, or nothing available). */
export function coverageDays(available: number, dailyUsage: number): number | null {
  if (dailyUsage <= 1e-9 || available <= QTY_EPS) return null;
  return Math.round(available / dailyUsage);
}

export interface ReorderInput {
  available: number;
  min: number;
  reorderPoint: number;
  max: number;
  /** Average daily usage over the usage window. */
  dailyUsage: number;
}

/**
 * Suggested reorder quantity (an estimate — FAMRIX stores no reorder quantity
 * or lead time), decision 4: up to the maximum when one is set; otherwise up
 * to the reorder point (or minimum) plus 30 days of average usage. Null when
 * there is nothing to aim at (no thresholds and no usage) or nothing is needed.
 */
export function reorderSuggestion(i: ReorderInput): { quantity: number; basis: 'max' | 'reorder_point' } | null {
  const available = Math.max(0, i.available);
  if (i.max > QTY_EPS) {
    const q = round3(i.max - available);
    return q > QTY_EPS ? { quantity: q, basis: 'max' } : null;
  }
  const point = i.reorderPoint > QTY_EPS ? i.reorderPoint : i.min;
  const target = point + REORDER_COVER_DAYS * Math.max(0, i.dailyUsage);
  if (target <= QTY_EPS) return null;
  const q = round3(target - available);
  return q > QTY_EPS ? { quantity: q, basis: 'reorder_point' } : null;
}
