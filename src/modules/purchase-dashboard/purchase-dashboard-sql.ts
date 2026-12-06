export { branchWhere, num } from '../sales-dashboard/sales-dashboard-sql';

/**
 * Supplier subledger rows with the branch of their source document (the
 * subledger has no branch column): invoice, return, voucher, manufacturing
 * order or opening balance — the Financial Center's derivation, so both show
 * the same balances. Amount we owe = credit − debit.
 */
export const SUPPLIER_TXN_FROM = `
  FROM supplier_transactions t
  LEFT JOIN purchase_invoices spi ON t.source_type = 'purchase_invoice' AND spi.id = t.source_id
  LEFT JOIN purchase_returns spr ON t.source_type = 'purchase_return' AND spr.id = t.source_id
  LEFT JOIN vouchers v ON t.source_type IN ('receipt_voucher','payment_voucher') AND v.id = t.source_id
  LEFT JOIN manufacturing_orders mo ON t.source_type = 'manufacturing' AND mo.id = t.source_id
  LEFT JOIN opening_balances ob ON t.source_type IN ('opening_balance','opening_balance_reversal') AND ob.id = t.source_id`;
export const SUPPLIER_TXN_BRANCH = 'COALESCE(spi.branch_id, spr.branch_id, v.branch_id, mo.branch_id, ob.branch_id)';

/**
 * Money paid to suppliers through vouchers: payment rows and the reversals of
 * vouchers — the movements the Financial Center counts as settled.
 * Amount paid = debit − credit. Cash purchases never reach this ledger.
 */
export const IS_SUPPLIER_PAYMENT = `(t.type IN ('payment','receipt') OR (t.type = 'reversal' AND t.source_type IN ('receipt_voucher','payment_voucher')))`;

export const POSTED_PURCHASE = `pi.deleted_at IS NULL AND pi.status = 'posted'`;
export const POSTED_PURCHASE_RETURN = `pr.deleted_at IS NULL AND pr.status = 'posted'`;

/** A line's item key: the product, or the free-text description of a direct (non-stock) line. */
export const LINE_KEY = (alias: string) => `COALESCE(${alias}.product_id, CONCAT('direct:', COALESCE(${alias}.direct_description, ${alias}.product_name, '')))`;

/** A return line's item key — taken from the invoice line it returns, so direct lines match their purchase. */
export const RETURN_LINE_KEY = `COALESCE(ri.product_id, CONCAT('direct:', COALESCE(ii.direct_description, ii.product_name, ri.product_name, '')))`;
