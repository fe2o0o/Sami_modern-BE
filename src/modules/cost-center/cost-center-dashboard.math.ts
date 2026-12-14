/**
 * Pure math for the cost-center dashboard (no database) — every rule that
 * decides a number lives here so it can be unit-tested.
 *
 * Sign convention (both are "positive = normal"):
 *  - revenue  = credit − debit on revenue accounts (returns, being debits, reduce it)
 *  - expenses = debit − credit on expense accounts (COGS included)
 *  - net      = revenue − expenses
 */
import { round2 } from '../accounting-report/ledger-math';
import { changePct, EPS, pct } from '../financial-center/financial-center-math';

export { round2, pct, changePct, EPS };

/** «Unusual increase» (D8): expenses up ≥ 25 % on the comparison window AND by ≥ 1,000. */
export const UNUSUAL_INCREASE_PCT = 25;
export const UNUSUAL_INCREASE_MIN = 1000;

export interface CenterNode {
  id: string;
  parentId: string | null;
  isHeader: boolean;
  type: string;
}

export interface Totals {
  revenue: number;
  expenses: number;
}

export const emptyTotals = (): Totals => ({ revenue: 0, expenses: 0 });

/** Natural-side amounts of one grouped movement. Balance-sheet types give zero. */
export function splitMovement(
  accountType: string,
  debit: number,
  credit: number,
): Totals {
  if (accountType === 'revenue')
    return { revenue: credit - debit, expenses: 0 };
  if (accountType === 'expense')
    return { revenue: 0, expenses: debit - credit };
  return emptyTotals();
}

export function addTotals(into: Totals, add: Totals): Totals {
  into.revenue = round2(into.revenue + add.revenue);
  into.expenses = round2(into.expenses + add.expenses);
  return into;
}

/** Every id in the subtree rooted at `rootId` (the root included). */
export function subtree(nodes: CenterNode[], rootId: string): string[] {
  const children = new Map<string, string[]>();
  for (const n of nodes) {
    if (!n.parentId) continue;
    const list = children.get(n.parentId) ?? [];
    list.push(n.id);
    children.set(n.parentId, list);
  }
  const out: string[] = [];
  const stack = [rootId];
  const seen = new Set<string>();
  while (stack.length) {
    const id = stack.pop()!;
    if (seen.has(id)) continue; // a corrupt cycle must not loop forever
    seen.add(id);
    out.push(id);
    stack.push(...(children.get(id) ?? []));
  }
  return out;
}

/**
 * Header totals (D4) = Σ of the amounts posted on their descendants. Amounts
 * only ever sit on lines (leaves), and each line has ONE center, so summing a
 * header's subtree counts each line once — a header never adds to its parent
 * on top of its children.
 */
export function rollUp(
  nodes: CenterNode[],
  own: Map<string, Totals>,
): Map<string, Totals> {
  const out = new Map<string, Totals>();
  for (const n of nodes) {
    const t = emptyTotals();
    for (const id of subtree(nodes, n.id)) {
      const o = own.get(id);
      if (o) addTotals(t, o);
    }
    out.set(n.id, t);
  }
  return out;
}

/**
 * D3: «net result / profit» is meaningful only for a center that earns revenue
 * — a sales-type center, or any center that actually carries revenue in the
 * window. Workshops, support and admin centers are cost-only.
 */
export function showsProfit(type: string, revenue: number): boolean {
  return type === 'sales' || Math.abs(revenue) >= EPS;
}

/** D8 — compared on expenses; a center with no spend in the comparison window is never flagged. */
export function isUnusualIncrease(now: number, before: number | null): boolean {
  if (before == null || before < EPS) return false;
  const change = changePct(now, before);
  return (
    change != null &&
    change >= UNUSUAL_INCREASE_PCT &&
    now - before >= UNUSUAL_INCREASE_MIN
  );
}

/**
 * Share of the window's movements that carry a center, by ABSOLUTE amount (a
 * return that nets a center to zero still counted as allocated). null when the
 * window has nothing to measure.
 */
export function completeness(
  allocatedAbs: number,
  unallocatedAbs: number,
): number | null {
  return pct(allocatedAbs, allocatedAbs + unallocatedAbs);
}
