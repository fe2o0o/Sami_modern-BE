import { BranchScope } from '../../common/utils/branch-scope.util';

/** ` AND <col> = ? AND <col> IN (?)` for the selected branch and the caller's scope (empty scope → nothing). */
export function branchWhere(col: string, branchId: string | undefined, scope: BranchScope): { sql: string; params: unknown[] } {
  const parts: string[] = [];
  const params: unknown[] = [];
  if (branchId) {
    parts.push(`${col} = ?`);
    params.push(branchId);
  }
  if (scope !== null) {
    if (!scope.length) parts.push('1 = 0');
    else {
      parts.push(`${col} IN (?)`);
      params.push(scope);
    }
  }
  return { sql: parts.length ? ` AND ${parts.join(' AND ')}` : '', params };
}

/**
 * Customer subledger rows with the branch of their source document (the
 * subledger has no branch column): invoice, return, voucher or opening balance.
 * Same derivation as the Financial Center, so both show the same balances.
 */
export const CUSTOMER_TXN_FROM = `
  FROM customer_transactions t
  LEFT JOIN sales_invoices si ON t.source_type = 'sales_invoice' AND si.id = t.source_id
  LEFT JOIN sales_returns sr ON t.source_type = 'sales_return' AND sr.id = t.source_id
  LEFT JOIN vouchers v ON t.source_type IN ('receipt_voucher','payment_voucher') AND v.id = t.source_id
  LEFT JOIN opening_balances ob ON t.source_type IN ('opening_balance','opening_balance_reversal') AND ob.id = t.source_id`;
export const CUSTOMER_TXN_BRANCH = 'COALESCE(si.branch_id, sr.branch_id, v.branch_id, ob.branch_id)';

/**
 * Money received from customers: receipt rows (receipt vouchers and the cash
 * part of cash invoices) and the reversals of receipt vouchers — the same
 * "payment" movements the Financial Center counts as collected.
 * Amount collected = credit − debit.
 */
export const IS_COLLECTION = `(t.type IN ('receipt','payment') OR (t.type = 'reversal' AND t.source_type IN ('receipt_voucher','payment_voucher')))`;

export const POSTED_INVOICE = `si.deleted_at IS NULL AND si.status = 'posted'`;
export const POSTED_RETURN = `sr.deleted_at IS NULL AND sr.status = 'posted'`;

export const num = (v: unknown): number => Number(v ?? 0) || 0;
