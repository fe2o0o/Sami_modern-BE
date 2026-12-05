/**
 * Pure rules behind the purchase dashboard (no I/O — unit tested). Money is
 * rounded to 2 decimals at every aggregate, like the rest of the purchases module.
 */
import { EPS, pct, round2, shiftIso } from '../financial-center/financial-center-math';

export { EPS, pct, round2 };

export interface PurchaseTotalsInput {
  /** Σ posted invoices after supplier discounts, before VAT (taxable_amount). */
  gross: number;
  /** Σ posted-return amounts before VAT, by return date. */
  returns: number;
  /** Posted invoices dated in the period. */
  invoiceCount: number;
}

export interface PurchaseTotals extends PurchaseTotalsInput {
  /** Net purchases = gross − returns (before VAT). */
  net: number;
  /** Average invoice = gross ÷ posted invoices (null without invoices). */
  averageInvoice: number | null;
  /** Returns as a % of gross purchases of the same period. */
  returnRate: number | null;
}

export function purchaseTotals(i: PurchaseTotalsInput): PurchaseTotals {
  return {
    gross: round2(i.gross),
    returns: round2(i.returns),
    invoiceCount: i.invoiceCount,
    net: round2(i.gross - i.returns),
    averageInvoice: i.invoiceCount > 0 ? round2(i.gross / i.invoiceCount) : null,
    returnRate: pct(i.returns, i.gross),
  };
}

/** Current vs previous value: absolute and % difference (null % when the base is ~0). */
export function compareValues(current: number, previous: number | null): { value: number; previous: number | null; difference: number | null; changePct: number | null } {
  if (previous == null) return { value: round2(current), previous: null, difference: null, changePct: null };
  return {
    value: round2(current),
    previous: round2(previous),
    difference: round2(current - previous),
    changePct: Math.abs(previous) >= EPS ? round2(((current - previous) / Math.abs(previous)) * 100) : null,
  };
}

/** Calendar windows ending at `asOf` (to date) and their previous counterparts: month, quarter, year. */
export function calendarWindows(asOf: string): { key: 'month' | 'quarter' | 'year'; current: { from: string; to: string }; previous: { from: string; to: string } }[] {
  const [y, m] = asOf.split('-').map(Number);
  const pad = (n: number) => String(n).padStart(2, '0');
  const lastDay = (yy: number, mm: number) => new Date(Date.UTC(yy, mm, 0)).getUTCDate(); // mm = 1..12
  const monthStart = (yy: number, mm: number) => `${yy}-${pad(mm)}-01`;
  const monthEnd = (yy: number, mm: number) => `${yy}-${pad(mm)}-${pad(lastDay(yy, mm))}`;
  const prevM = m === 1 ? { y: y - 1, m: 12 } : { y, m: m - 1 };
  const q = Math.floor((m - 1) / 3); // 0..3
  const qStart = q * 3 + 1;
  const pq = q === 0 ? { y: y - 1, start: 10 } : { y, start: qStart - 3 };
  return [
    { key: 'month', current: { from: monthStart(y, m), to: monthEnd(y, m) }, previous: { from: monthStart(prevM.y, prevM.m), to: monthEnd(prevM.y, prevM.m) } },
    { key: 'quarter', current: { from: monthStart(y, qStart), to: monthEnd(y, qStart + 2) }, previous: { from: monthStart(pq.y, pq.start), to: monthEnd(pq.y, pq.start + 2) } },
    { key: 'year', current: { from: `${y}-01-01`, to: `${y}-12-31` }, previous: { from: `${y - 1}-01-01`, to: `${y - 1}-12-31` } },
  ];
}

/**
 * Like-for-like version of a calendar window: the current window runs to
 * `asOf` (to date) and the previous one covers the same number of days from
 * its own start — so a half-finished month is compared with the first half of
 * the month before, not with a whole month.
 */
export function likeForLike(w: { current: { from: string; to: string }; previous: { from: string; to: string } }, asOf: string) {
  const day = 86_400_000;
  const t = (iso: string) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10));
  const curTo = asOf < w.current.to ? asOf : w.current.to;
  const elapsed = Math.max(0, Math.round((t(curTo) - t(w.current.from)) / day));
  const prevTo = shiftIso(w.previous.from, elapsed);
  return {
    current: { from: w.current.from, to: curTo },
    previous: { from: w.previous.from, to: prevTo < w.previous.to ? prevTo : w.previous.to },
    complete: curTo === w.current.to,
  };
}

/** The 12 months ending with the month of `asOf`, oldest first (YYYY-MM). */
export function last12Months(asOf: string): string[] {
  const [y, m] = asOf.split('-').map(Number);
  const out: string[] = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(Date.UTC(y, m - 1 - i, 1));
    out.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  return out;
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

/**
 * Unusual spending months: a month whose purchases exceed `factor` × the
 * median of the months BEFORE it that had purchases — only judged once at
 * least `minHistory` such months exist, so a young dataset flags nothing.
 */
export function spendingSpikes(series: { month: string; amount: number }[], minHistory = 6, factor = 1.5): { month: string; amount: number; baseline: number; ratio: number }[] {
  const out: { month: string; amount: number; baseline: number; ratio: number }[] = [];
  for (let i = 0; i < series.length; i++) {
    const history = series.slice(0, i).map((s) => s.amount).filter((a) => a > EPS);
    if (history.length < minHistory) continue;
    const base = median(history);
    if (base > EPS && series[i].amount > base * factor) out.push({ month: series[i].month, amount: round2(series[i].amount), baseline: round2(base), ratio: round2(series[i].amount / base) });
  }
  return out;
}

/** One purchase line of a product (in one unit), for price history. */
export interface PriceLine {
  /** The invoice (its number: same-day purchases are ordered by it, i.e. in the order they were made). */
  invoiceId: string;
  date: string;
  /** Effective unit price: line net (after line discount, before VAT) ÷ quantity. */
  unitPrice: number;
}

/**
 * Last and previous purchase price of a product in one unit: the latest line,
 * and the latest line on an EARLIER invoice (same-invoice lines are one
 * purchase). The change is shown only when both exist.
 */
export function priceChange(lines: PriceLine[]): { last: number | null; lastDate: string | null; previous: number | null; previousDate: string | null; changePct: number | null } {
  const sorted = [...lines].sort((a, b) => (a.date === b.date ? a.invoiceId.localeCompare(b.invoiceId) : a.date.localeCompare(b.date)));
  const last = sorted[sorted.length - 1];
  if (!last) return { last: null, lastDate: null, previous: null, previousDate: null, changePct: null };
  const prev = [...sorted].reverse().find((l) => l.invoiceId !== last.invoiceId);
  const p = prev ? round2(prev.unitPrice) : null;
  return {
    last: round2(last.unitPrice),
    lastDate: last.date,
    previous: p,
    previousDate: prev?.date ?? null,
    changePct: p != null && p > EPS ? round2(((last.unitPrice - p) / p) * 100) : null,
  };
}

export type SupplierPaymentStatus = 'settled' | 'notDue' | 'overdue' | 'advance';

/** Payment status of a supplier balance (positive = we owe them). */
export function supplierPaymentStatus(outstanding: number, overdue: number): SupplierPaymentStatus {
  if (outstanding < -EPS) return 'advance';
  if (outstanding <= EPS) return 'settled';
  return overdue > EPS ? 'overdue' : 'notDue';
}

/** Share of the largest supplier and the top 3 in net purchases (dependency). */
export function concentration(nets: number[]): { top1Pct: number | null; top3Pct: number | null } {
  const positive = nets.filter((v) => v > EPS).sort((a, b) => b - a);
  const total = positive.reduce((s, v) => s + v, 0);
  if (total <= EPS) return { top1Pct: null, top3Pct: null };
  return { top1Pct: pct(positive[0], total), top3Pct: pct(positive.slice(0, 3).reduce((s, v) => s + v, 0), total) };
}

export { shiftIso };
