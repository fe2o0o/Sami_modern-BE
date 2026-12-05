/**
 * Pure accounting math for the Financial Intelligence Center. No database, no
 * framework — every rule that decides a number on the dashboard lives here so
 * it can be unit-tested and documented in one place.
 */
import { AccountSubType, AccountType } from '../chart-of-account/enums/account.enum';
import { round2 } from '../accounting-report/ledger-math';

export { round2 };

export type CompareMode = 'previous' | 'last_year' | 'custom' | 'none';
export type Bucket = 'day' | 'month';

/** Half-a-piaster tolerance for treating an amount as zero. */
export const EPS = 0.005;

export const pct = (part: number, whole: number): number | null => (Math.abs(whole) >= EPS ? round2((part / whole) * 100) : null);
export const changePct = (now: number, before: number | null | undefined): number | null =>
  before == null || Math.abs(before) < EPS ? null : round2(((now - before) / Math.abs(before)) * 100);

// =========================================================
// DATES
// =========================================================
export function shiftIso(iso: string, days: number, years = 0): string {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y + years, m - 1, d + days)).toISOString().slice(0, 10);
}

export function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 86_400_000);
}

/**
 * The comparison window for a selected period.
 *  previous  → the same number of days immediately before `from`
 *  last_year → the same calendar dates one year earlier
 *  custom    → the caller's own window
 *  none      → no comparison
 */
export function compareWindow(
  from: string,
  to: string,
  mode: CompareMode,
  custom?: { from?: string; to?: string },
): { from: string; to: string } | null {
  if (mode === 'none') return null;
  if (mode === 'custom') return custom?.from && custom?.to ? { from: custom.from, to: custom.to } : null;
  if (mode === 'last_year') return { from: shiftIso(from, 0, -1), to: shiftIso(to, 0, -1) };
  const days = daysBetween(from, to) + 1;
  return { from: shiftIso(from, -days), to: shiftIso(from, -1) };
}

/** Day buckets up to ~2 months, month buckets beyond (keeps charts readable). */
export function bucketFor(from: string, to: string): Bucket {
  return daysBetween(from, to) + 1 > 62 ? 'month' : 'day';
}

export function bucketKey(dateIso: string, bucket: Bucket): string {
  return bucket === 'month' ? dateIso.slice(0, 7) : dateIso.slice(0, 10);
}

/** Every bucket key in [from, to] in order (so charts have no gaps). */
export function bucketKeys(from: string, to: string, bucket: Bucket): string[] {
  const keys: string[] = [];
  if (bucket === 'day') {
    for (let d = from; d <= to; d = shiftIso(d, 1)) keys.push(d);
    return keys;
  }
  let [y, m] = from.split('-').map(Number);
  const end = to.slice(0, 7);
  for (;;) {
    const k = `${y}-${String(m).padStart(2, '0')}`;
    keys.push(k);
    if (k >= end) break;
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return keys;
}

/** Last calendar day covered by a bucket, clipped to `to`. */
export function bucketEnd(key: string, bucket: Bucket, to: string): string {
  if (bucket === 'day') return key;
  const [y, m] = key.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  return last > to ? to : last;
}

// =========================================================
// PROFITABILITY CLASSIFICATION
// =========================================================
export type PnlClass = 'revenue' | 'otherRevenue' | 'cogs' | 'operatingExpense' | 'otherExpense';

/**
 * Where a revenue/expense account lands in the profitability waterfall.
 *  - revenue accounts → operating revenue, except sub-type OTHER_REVENUE
 *    (sales returns are a contra-revenue account: they reduce revenue)
 *  - expense accounts → COGS (sub-type COGS), other expense (OTHER_EXPENSE),
 *    everything else is an operating expense (operating, manufacturing,
 *    inventory adjustments and unclassified expense accounts)
 * Balance-sheet accounts return null.
 */
export function pnlClass(type: AccountType, subType: AccountSubType | null): PnlClass | null {
  if (type === AccountType.REVENUE) return subType === AccountSubType.OTHER_REVENUE ? 'otherRevenue' : 'revenue';
  if (type === AccountType.EXPENSE) {
    if (subType === AccountSubType.COGS) return 'cogs';
    if (subType === AccountSubType.OTHER_EXPENSE) return 'otherExpense';
    return 'operatingExpense';
  }
  return null;
}

/** Natural-side amount of a movement: revenue is credit-normal, expense debit-normal. */
export function pnlAmount(cls: PnlClass, debit: number, credit: number): number {
  return cls === 'revenue' || cls === 'otherRevenue' ? credit - debit : debit - credit;
}

export interface PnlBucket {
  revenue: number;
  otherRevenue: number;
  cogs: number;
  operatingExpense: number;
  otherExpense: number;
}

export const emptyPnl = (): PnlBucket => ({ revenue: 0, otherRevenue: 0, cogs: 0, operatingExpense: 0, otherExpense: 0 });

export interface PerformanceTotals {
  /** Net operating revenue (sales less returns/discount contra accounts). */
  revenue: number;
  otherRevenue: number;
  cogs: number;
  grossProfit: number;
  grossMargin: number | null;
  operatingExpenses: number;
  operatingProfit: number;
  operatingMargin: number | null;
  otherExpenses: number;
  /** COGS + operating + other expenses (everything on expense accounts). */
  totalExpenses: number;
  /** = (revenue + other revenue) − all expenses — identical to the income statement. */
  netProfit: number;
  netMargin: number | null;
}

export function performanceTotals(b: PnlBucket): PerformanceTotals {
  const revenue = round2(b.revenue);
  const otherRevenue = round2(b.otherRevenue);
  const cogs = round2(b.cogs);
  const operatingExpenses = round2(b.operatingExpense);
  const otherExpenses = round2(b.otherExpense);
  const grossProfit = round2(revenue - cogs);
  const operatingProfit = round2(grossProfit - operatingExpenses);
  const netProfit = round2(operatingProfit + otherRevenue - otherExpenses);
  return {
    revenue,
    otherRevenue,
    cogs,
    grossProfit,
    grossMargin: pct(grossProfit, revenue),
    operatingExpenses,
    operatingProfit,
    operatingMargin: pct(operatingProfit, revenue),
    otherExpenses,
    totalExpenses: round2(cogs + operatingExpenses + otherExpenses),
    netProfit,
    netMargin: pct(netProfit, revenue + otherRevenue),
  };
}

// =========================================================
// BALANCE-SHEET CLASSIFICATION
// =========================================================
export type PositionClass =
  | 'cashAndBank'
  | 'receivables'
  | 'inventory'
  | 'otherCurrentAssets'
  | 'fixedAssets'
  | 'otherAssets'
  | 'payables'
  | 'taxLiabilities'
  | 'salaryLiabilities'
  | 'otherLiabilities'
  | 'capital'
  | 'retainedEarnings'
  | 'otherEquity';

const SUBTYPE_POSITION: Partial<Record<AccountSubType, PositionClass>> = {
  [AccountSubType.CASH]: 'cashAndBank',
  [AccountSubType.BANK]: 'cashAndBank',
  [AccountSubType.ACCOUNTS_RECEIVABLE]: 'receivables',
  [AccountSubType.INVENTORY_RAW_MATERIAL]: 'inventory',
  [AccountSubType.INVENTORY_WIP]: 'inventory',
  [AccountSubType.INVENTORY_FINISHED_GOODS]: 'inventory',
  [AccountSubType.TAX_RECEIVABLE]: 'otherCurrentAssets',
  [AccountSubType.OTHER_RECEIVABLE]: 'otherCurrentAssets',
  [AccountSubType.FIXED_ASSET]: 'fixedAssets',
  [AccountSubType.ACCOUNTS_PAYABLE]: 'payables',
  [AccountSubType.TAX_PAYABLE]: 'taxLiabilities',
  [AccountSubType.SALARY_PAYABLE]: 'salaryLiabilities',
  [AccountSubType.OTHER_PAYABLE]: 'otherLiabilities',
  [AccountSubType.CAPITAL]: 'capital',
  [AccountSubType.RETAINED_EARNINGS]: 'retainedEarnings',
  [AccountSubType.OPENING_BALANCE_EQUITY]: 'otherEquity',
};

export const CURRENT_ASSET_CLASSES: PositionClass[] = ['cashAndBank', 'receivables', 'inventory', 'otherCurrentAssets'];

export interface AccountNode {
  id: string;
  parentId: string | null;
  type: AccountType;
  subType: AccountSubType | null;
}

/**
 * Balance-sheet class of an account. Classified accounts use their sub-type.
 * An unclassified account inherits the class shared by the classified accounts
 * of its parent group (e.g. «بضاعة مباعة لم تُسلَّم» under «المخزون» → inventory);
 * if the group is mixed or has none, it falls back to "other" for its type.
 * Liabilities have no long-term sub-type, so every liability is current.
 */
export function positionClass(account: AccountNode, children: Map<string, AccountNode[]>): { cls: PositionClass; inferred: boolean } | null {
  const fallback: Partial<Record<AccountType, PositionClass>> = {
    [AccountType.ASSET]: 'otherAssets',
    [AccountType.LIABILITY]: 'otherLiabilities',
    [AccountType.EQUITY]: 'otherEquity',
  };
  if (!fallback[account.type]) return null;
  const own = account.subType ? SUBTYPE_POSITION[account.subType] : undefined;
  if (own) return { cls: own, inferred: false };
  if (account.parentId) {
    const siblings = (children.get(account.parentId) ?? []).filter((s) => s.id !== account.id && s.type === account.type && s.subType);
    const classes = new Set(siblings.map((s) => SUBTYPE_POSITION[s.subType!]).filter(Boolean));
    if (classes.size === 1) return { cls: [...classes][0]!, inferred: true };
  }
  return { cls: fallback[account.type]!, inferred: false };
}

/** Natural-side balance: assets debit-normal; liabilities & equity credit-normal. */
export function positionAmount(type: AccountType, debit: number, credit: number): number {
  return type === AccountType.ASSET ? debit - credit : credit - debit;
}

// =========================================================
// RECEIVABLES / PAYABLES — open items & aging
// =========================================================
export type PartyMovementKind = 'charge' | 'payment' | 'return';

export interface PartyMovement {
  date: string;
  /** Subledger row type (sales_invoice, receipt, reversal…). */
  type: string;
  sourceType: string | null;
  sourceId: string | null;
  rowId: string;
  /** Signed so that a positive amount INCREASES what the party owes / is owed. */
  amount: number;
}

const PAYMENT_TYPES = new Set(['receipt', 'payment']);
const RETURN_TYPES = new Set(['sales_return', 'purchase_return']);
const VOUCHER_SOURCES = new Set(['receipt_voucher', 'payment_voucher']);
const RETURN_SOURCES = new Set(['sales_return', 'purchase_return']);

/**
 * What a subledger row represents for the party's account:
 *  payment → receipts / payments (a reversal of a voucher counts here too)
 *  return  → sales / purchase returns (and their reversals)
 *  charge  → invoices, opening balances, manufacturing fees, adjustments
 *            and reversals of those
 */
export function movementKind(type: string, sourceType: string | null): PartyMovementKind {
  if (PAYMENT_TYPES.has(type)) return 'payment';
  if (RETURN_TYPES.has(type)) return 'return';
  if (type === 'reversal' && sourceType) {
    if (VOUCHER_SOURCES.has(sourceType)) return 'payment';
    if (RETURN_SOURCES.has(sourceType)) return 'return';
  }
  return 'charge';
}

export interface AgingBuckets {
  current: number;
  d1_30: number;
  d31_60: number;
  d61_90: number;
  d90_plus: number;
}

export const emptyAging = (): AgingBuckets => ({ current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90_plus: 0 });

export function agingBucket(daysOverdue: number): keyof AgingBuckets {
  if (daysOverdue <= 0) return 'current';
  if (daysOverdue <= 30) return 'd1_30';
  if (daysOverdue <= 60) return 'd31_60';
  if (daysOverdue <= 90) return 'd61_90';
  return 'd90_plus';
}

export interface OpenItem {
  date: string;
  dueDate: string;
  amount: number;
  daysOverdue: number;
  sourceType: string | null;
  /** The charge document (e.g. the sales invoice) this open amount belongs to. */
  sourceId: string | null;
}

export interface PartyPosition {
  charges: number;
  payments: number;
  returns: number;
  outstanding: number;
  openItems: OpenItem[];
  aging: AgingBuckets;
  overdue: number;
  oldestDueDate: string | null;
  maxDaysOverdue: number;
}

/**
 * A party's balance and open items as of `asOf`.
 *
 * Invoices are not matched to payments in FAMRIX, so open items are derived
 * with the standard FIFO rule: payments, returns and credits settle the
 * OLDEST charges first, i.e. the outstanding balance is made of the most
 * recent charges. Each charge's reversal is netted against it first (a fully
 * reversed invoice is never an open item). Due date = charge date + the
 * party's payment terms (0 when none — due immediately).
 * `agingDate` (default asOf) is the day overdue days are counted to — never
 * later than today, so a period ending in the future does not age invoices early.
 */
export function partyPosition(movements: PartyMovement[], asOf: string, paymentTermsDays: number | null, agingDate: string = asOf): PartyPosition {
  let charges = 0;
  let payments = 0;
  let returns = 0;
  const chargeDocs = new Map<string, { date: string; amount: number; sourceType: string | null; sourceId: string | null }>();
  for (const m of movements) {
    if (m.date > asOf) continue;
    const kind = movementKind(m.type, m.sourceType);
    if (kind === 'payment') payments -= m.amount;
    else if (kind === 'return') returns -= m.amount;
    else {
      charges += m.amount;
      const key = m.sourceType && m.sourceId ? `${m.sourceType}:${m.sourceId}` : `row:${m.rowId}`;
      const doc = chargeDocs.get(key) ?? { date: m.date, amount: 0, sourceType: m.sourceType, sourceId: m.sourceType && m.sourceId ? m.sourceId : null };
      doc.amount += m.amount;
      if (m.amount > 0 && m.date < doc.date) doc.date = m.date;
      chargeDocs.set(key, doc);
    }
  }
  const outstanding = round2(charges - payments - returns);
  const terms = Math.max(0, paymentTermsDays ?? 0);
  const aging = emptyAging();
  const openItems: OpenItem[] = [];
  let remaining = outstanding;
  const docs = [...chargeDocs.values()].filter((d) => d.amount > EPS).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  for (const d of docs) {
    if (remaining <= EPS) break;
    const amount = round2(Math.min(remaining, d.amount));
    remaining = round2(remaining - amount);
    const dueDate = shiftIso(d.date, terms);
    const daysOverdue = Math.max(0, daysBetween(dueDate, agingDate));
    openItems.push({ date: d.date, dueDate, amount, daysOverdue, sourceType: d.sourceType, sourceId: d.sourceId });
    aging[agingBucket(daysOverdue)] = round2(aging[agingBucket(daysOverdue)] + amount);
  }
  // A positive balance not explained by any charge (data imported without documents) is aged as current.
  if (remaining > EPS) aging.current = round2(aging.current + remaining);
  const overdue = round2(aging.d1_30 + aging.d31_60 + aging.d61_90 + aging.d90_plus);
  const overdueItems = openItems.filter((i) => i.daysOverdue > 0);
  const oldest = openItems.length ? openItems.reduce((a, b) => (a.dueDate < b.dueDate ? a : b)) : null;
  return {
    charges: round2(charges),
    payments: round2(payments),
    returns: round2(returns),
    outstanding,
    openItems,
    aging,
    overdue,
    oldestDueDate: oldest?.dueDate ?? null,
    maxDaysOverdue: overdueItems.length ? Math.max(...overdueItems.map((i) => i.daysOverdue)) : 0,
  };
}

export type PartyRisk = 'ok' | 'watch' | 'high';

/**
 * Collection risk of a customer (or urgency of a supplier):
 *  high  → anything more than 90 days overdue, or over the credit limit
 *  watch → anything more than 30 days overdue
 *  ok    → otherwise
 */
export function partyRisk(p: PartyPosition, creditLimit = 0): PartyRisk {
  if (p.aging.d90_plus > EPS) return 'high';
  if (creditLimit > EPS && p.outstanding > creditLimit + EPS) return 'high';
  if (p.aging.d31_60 + p.aging.d61_90 > EPS) return 'watch';
  return 'ok';
}

/** Not-yet-due open items split by how soon they fall due (for the expected cash view). */
export function dueWindows(items: OpenItem[], asOf: string): { d0_30: number; d31_60: number; d61_90: number; beyond90: number; overdue: number } {
  const out = { d0_30: 0, d31_60: 0, d61_90: 0, beyond90: 0, overdue: 0 };
  for (const i of items) {
    if (i.daysOverdue > 0) {
      out.overdue = round2(out.overdue + i.amount);
      continue;
    }
    const until = daysBetween(asOf, i.dueDate);
    const k = until <= 30 ? 'd0_30' : until <= 60 ? 'd31_60' : until <= 90 ? 'd61_90' : 'beyond90';
    out[k] = round2(out[k] + i.amount);
  }
  return out;
}
