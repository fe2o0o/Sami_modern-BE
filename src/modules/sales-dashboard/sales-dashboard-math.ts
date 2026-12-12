/**
 * Pure rules behind the sales dashboard (no I/O — unit tested). Money is
 * rounded to 2 decimals at every aggregate, like the rest of the sales module.
 */
import { EPS, daysBetween, pct, round2, shiftIso } from '../financial-center/financial-center-math';

export { EPS, pct, round2 };

export type Grouping = 'day' | 'week' | 'month';
export const GROUPINGS: Grouping[] = ['day', 'week', 'month'];

/** Default grouping for a range: days up to a month, weeks up to ~4 months, then months. */
export function autoGrouping(from: string, to: string): Grouping {
  const days = daysBetween(from, to) + 1;
  if (days <= 31) return 'day';
  if (days <= 120) return 'week';
  return 'month';
}

/** Day of week of an ISO date (0 = Sunday … 6 = Saturday), timezone-free. */
function weekday(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/**
 * Bucket of a date: the day itself, the SATURDAY that starts its business week
 * (the same week the period presets use), or the month (YYYY-MM).
 */
export function groupKey(dateIso: string, g: Grouping): string {
  const date = dateIso.slice(0, 10);
  if (g === 'month') return date.slice(0, 7);
  if (g === 'week') return shiftIso(date, -((weekday(date) + 1) % 7));
  return date;
}

/** Every bucket of [from, to] in order — empty buckets included so trends have no gaps. */
export function groupKeys(from: string, to: string, g: Grouping): string[] {
  const keys: string[] = [];
  let cur = from;
  let guard = 0;
  while (cur <= to && guard++ < 2000) {
    const k = groupKey(cur, g);
    if (keys[keys.length - 1] !== k) keys.push(k);
    if (g === 'day') cur = shiftIso(cur, 1);
    else if (g === 'week') cur = shiftIso(k, 7);
    else {
      const [y, m] = k.split('-').map(Number);
      cur = `${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, '0')}-01`;
    }
  }
  return keys;
}

export interface SalesTotalsInput {
  /** Σ invoice subtotal (quantity × price) — before discounts, returns and VAT. */
  gross: number;
  /** Σ invoice discount. */
  discounts: number;
  /** Σ invoice amount before VAT (= gross − discounts). */
  invoiced: number;
  /** Σ posted-return amount before VAT, by return date. */
  returns: number;
  /** Posted invoices dated in the period. */
  invoiceCount: number;
}

export interface SalesTotals extends SalesTotalsInput {
  /** Net sales = invoiced − returns (before VAT) — the profit & loss report's figure. */
  netSales: number;
  /** Average order value = net sales ÷ posted invoices (null without invoices). */
  averageOrderValue: number | null;
  /** Returns as a % of the period's invoiced amount (both before VAT). */
  returnRate: number | null;
}

export function salesTotals(i: SalesTotalsInput): SalesTotals {
  const netSales = round2(i.invoiced - i.returns);
  return {
    gross: round2(i.gross),
    discounts: round2(i.discounts),
    invoiced: round2(i.invoiced),
    returns: round2(i.returns),
    invoiceCount: i.invoiceCount,
    netSales,
    averageOrderValue: i.invoiceCount > 0 ? round2(netSales / i.invoiceCount) : null,
    returnRate: pct(i.returns, i.invoiced),
  };
}

/**
 * Collection rate = money collected from customers in the period ÷ what was
 * billed to them in the period (invoices incl. VAT − returns incl. VAT).
 * Above 100% = older debts were collected too. Null when nothing was billed.
 */
export function collectionRate(collected: number, billed: number): number | null {
  return billed > EPS ? round2((collected / billed) * 100) : null;
}

export type CustomerSegment = 'new' | 'returning' | 'inactive';

export interface CustomerActivity {
  customerId: string;
  /** First posted invoice ever (≤ period end). */
  firstInvoiceDate: string;
  /** Last posted invoice dated BEFORE the period (null = none). */
  lastBeforePeriod: string | null;
  /** Posted invoices dated in the period. */
  invoicesInPeriod: number;
}

/**
 * Behaviour segment of a customer for [from, to]:
 *  new       → their first-ever posted invoice falls in the period
 *  returning → bought in the period AND before it
 *  inactive  → bought in the `lookbackDays` before the period, nothing in it
 *  null      → none of these (e.g. last purchase older than the look-back)
 */
export function customerSegment(a: CustomerActivity, from: string, lookbackDays = 365): CustomerSegment | null {
  if (a.invoicesInPeriod > 0) return a.firstInvoiceDate >= from ? 'new' : 'returning';
  if (a.lastBeforePeriod && a.lastBeforePeriod >= shiftIso(from, -lookbackDays)) return 'inactive';
  return null;
}

/**
 * High-value customers: the smallest set of the period's buyers (largest first)
 * whose net sales reach `share` (80%) of the total. Customers with zero or
 * negative net sales are never high-value.
 */
export function highValueSet(rows: { id: string; net: number }[], share = 0.8): Set<string> {
  const positive = rows.filter((r) => r.net > EPS).sort((a, b) => b.net - a.net);
  const total = positive.reduce((s, r) => s + r.net, 0);
  const out = new Set<string>();
  if (total <= EPS) return out;
  let running = 0;
  for (const r of positive) {
    if (running >= total * share - EPS) break;
    out.add(r.id);
    running += r.net;
  }
  return out;
}

/**
 * Expected date of a delivery order: the date set on the order, else the
 * earliest promised date among its invoice lines. Null when neither exists.
 */
export function expectedDate(orderExpected: string | null, earliestLinePromise: string | null): string | null {
  return orderExpected ?? earliestLinePromise ?? null;
}

/** An order still not fully delivered whose expected date is before today. */
export function isDelayed(open: boolean, expected: string | null, today: string): boolean {
  return open && !!expected && expected < today;
}

/** A product is flagged when this share of its sold quantity came back… */
export const HIGH_RETURN_RATE_PCT = 10;
/** …and at least this much of it was sold in the period (same unit) — a 1-of-1 return is noise. */
export const MIN_SOLD_FOR_RETURN_RATE = 5;

/**
 * Return rate of one product in one unit = returned ÷ sold quantity of the
 * same period (%). Null when nothing was sold in the period (e.g. a return of
 * an older invoice). May pass 100% when older sales come back.
 */
export function productReturnRate(returnedQty: number, soldQty: number): number | null {
  return soldQty > EPS ? round2((returnedQty / soldQty) * 100) : null;
}

/** High return rate: at least HIGH_RETURN_RATE_PCT of a product sold at least MIN_SOLD_FOR_RETURN_RATE times. */
export function isHighReturnRate(returnedQty: number, soldQty: number): boolean {
  const rate = productReturnRate(returnedQty, soldQty);
  return rate != null && soldQty >= MIN_SOLD_FOR_RETURN_RATE - EPS && rate >= HIGH_RETURN_RATE_PCT - EPS;
}

/** Time from invoice to return, in the order the dashboard shows them. */
export const RETURN_AGE_BUCKETS = ['0-7', '8-30', '31-90', '90+'] as const;
export type ReturnAgeBucket = (typeof RETURN_AGE_BUCKETS)[number];

export function returnAgeBucket(days: number): ReturnAgeBucket {
  if (days <= 7) return '0-7';
  if (days <= 30) return '8-30';
  if (days <= 90) return '31-90';
  return '90+';
}

/**
 * Paid / returned / remaining of one POSTED invoice. `openAmount` is the part
 * of the invoice still unsettled in the customer's FIFO position (receipts and
 * credit returns applied to the oldest charges first); `returned` is what was
 * returned against this invoice (posted returns incl. VAT). Returns are not
 * payments, so paid = total − returned − remaining (never below zero).
 * A cash invoice is settled at posting (its receipt is in the same subledger).
 */
export function invoiceSettlement(total: number, openAmount: number, returned = 0): { paid: number; returned: number; remaining: number } {
  const net = Math.max(total - Math.max(returned, 0), 0);
  const remaining = round2(Math.min(Math.max(openAmount, 0), net));
  return { paid: round2(Math.max(net - remaining, 0)), returned: round2(Math.min(Math.max(returned, 0), total)), remaining };
}
