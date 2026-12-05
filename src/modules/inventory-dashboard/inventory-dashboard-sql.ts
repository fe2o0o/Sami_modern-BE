import { BranchScope } from '../../common/utils/branch-scope.util';
import { branchWhere } from '../sales-dashboard/sales-dashboard-sql';

export { branchWhere, num } from '../sales-dashboard/sales-dashboard-sql';

/** The dashboard's inventory scope, already resolved (category → its whole subtree). */
export interface InventoryFilter {
  branchId?: string;
  warehouseId?: string;
  productId?: string;
  categoryIds: string[] | null;
  productType?: string;
}

export interface SqlPart {
  sql: string;
  params: unknown[];
}

/**
 * ` AND …` restricting a warehouse alias and a product alias to the scope: the
 * selected branch and the caller's branches (through the warehouse — a warehouse
 * with no branch is visible only to users who see every branch), the warehouse,
 * the product, the category subtree and the product type.
 */
export function scopeWhere(f: InventoryFilter, scope: BranchScope, w = 'w', p = 'p'): SqlPart {
  const b = branchWhere(`${w}.branch_id`, f.branchId, scope);
  let sql = b.sql;
  const params = [...b.params];
  if (f.warehouseId) {
    sql += ` AND ${w}.id = ?`;
    params.push(f.warehouseId);
  }
  sql += productWhere(f, p, params);
  return { sql, params };
}

/** ` AND …` for the product-side filters only (master-data counts ignore branch and warehouse). */
export function productWhere(f: InventoryFilter, p: string, params: unknown[]): string {
  let sql = '';
  if (f.productId) {
    sql += ` AND ${p}.id = ?`;
    params.push(f.productId);
  }
  if (f.categoryIds) {
    sql += f.categoryIds.length ? ` AND ${p}.category_id IN (?)` : ' AND 1 = 0';
    if (f.categoryIds.length) params.push(f.categoryIds);
  }
  if (f.productType) {
    sql += ` AND ${p}.product_type = ?`;
    params.push(f.productType);
  }
  return sql;
}

/** Products that hold stock: tracked, not a service. */
export const STOCK_PRODUCT = `p.track_inventory = 1 AND p.product_type <> 'service'`;

/**
 * Joins a movement (`m`) needs: its warehouse (`w`), product (`p`), and the
 * manufacturing order it came from (`mo`) — which tells a finished product
 * (the order's own product) from a component consumed by it.
 */
export const MOVEMENT_JOINS = `
  JOIN warehouses w ON w.id = m.warehouse_id
  JOIN products p ON p.id = m.product_id
  LEFT JOIN manufacturing_orders mo ON m.source_type = 'manufacturing' AND mo.id = m.source_id`;

/** The other warehouse of a transfer leg (`st` = its transfer, `cw` = the counterpart warehouse). */
export const TRANSFER_JOINS = `
  LEFT JOIN stock_transfers st ON m.source_type = 'stock_transfer' AND st.id = m.source_id
  LEFT JOIN warehouses cw ON cw.id = CASE WHEN m.warehouse_id = st.from_warehouse_id THEN st.to_warehouse_id ELSE st.from_warehouse_id END`;

/**
 * True for a transfer leg whose counterpart warehouse is ALSO in scope: the
 * pair moves stock inside the scope and is not a company-wide (or branch-wide)
 * inflow or outflow. With one warehouse selected, every leg crosses its edge.
 * Needs `TRANSFER_JOINS`.
 */
export function internalTransfer(f: InventoryFilter, scope: BranchScope): SqlPart {
  if (f.warehouseId) return { sql: '0', params: [] };
  const b = branchWhere('cw.branch_id', f.branchId, scope);
  return { sql: `(st.id IS NOT NULL AND cw.id IS NOT NULL${b.sql})`, params: b.params };
}

/**
 * The business event of a movement. The stored type alone is not enough: a
 * reversed purchase INVOICE is stored as purchase_return (source = the invoice),
 * and `manufacturing` covers finished goods (the order's own product), components
 * consumed or given back, and made-to-order units moved by a sales return
 * (an out + in pair in one warehouse). Same rules as Product 360's flows.
 */
export const EVENT_SQL = `CASE
    WHEN m.movement_type = 'opening' THEN 'opening'
    WHEN m.movement_type = 'opening_reversal' THEN 'opening_reversal'
    WHEN m.movement_type = 'purchase' THEN 'purchase'
    WHEN m.movement_type = 'purchase_return' AND m.source_type = 'purchase_invoice' THEN 'purchase_reversal'
    WHEN m.movement_type = 'purchase_return' AND m.direction = 'out' THEN 'purchase_return'
    WHEN m.movement_type = 'purchase_return' THEN 'purchase_return_reversal'
    WHEN m.movement_type = 'sale' THEN 'sale'
    WHEN m.movement_type = 'sale_reversal' THEN 'sale_reversal'
    WHEN m.movement_type = 'sale_return' AND m.direction = 'in' THEN 'sale_return'
    WHEN m.movement_type = 'sale_return' THEN 'sale_return_reversal'
    WHEN m.movement_type = 'manufacturing' AND m.source_type = 'sales_return' THEN 'mto_reclass'
    WHEN m.movement_type = 'manufacturing' AND m.source_type = 'manufacturing' AND mo.product_id = m.product_id AND m.direction = 'in' THEN 'production_output'
    WHEN m.movement_type = 'manufacturing' AND m.source_type = 'manufacturing' AND mo.product_id = m.product_id THEN 'production_reversal'
    WHEN m.movement_type = 'manufacturing' AND m.source_type = 'manufacturing' AND m.direction = 'out' THEN 'production_consumption'
    WHEN m.movement_type = 'manufacturing' AND m.source_type = 'manufacturing' THEN 'production_material_in'
    WHEN m.movement_type = 'transfer' AND m.direction = 'in' THEN 'transfer_in'
    WHEN m.movement_type = 'transfer' THEN 'transfer_out'
    WHEN m.movement_type = 'adjustment' AND m.direction = 'in' THEN 'adjustment_in'
    WHEN m.movement_type = 'adjustment' THEN 'adjustment_out'
    ELSE 'other'
  END`;

/** +quantity into stock, −quantity out of it. */
export const SIGNED_QTY = `(CASE WHEN m.direction = 'in' THEN m.quantity ELSE -m.quantity END)`;
/** +value into stock, −value out of it, at the cost each movement moved at. */
export const SIGNED_VALUE = `(CASE WHEN m.direction = 'in' THEN m.quantity * m.unit_cost ELSE -m.quantity * m.unit_cost END)`;

/**
 * Cost of goods issued to customers, net: sales issues (delivery notes and
 * direct invoices) − their reversals − sales returns + return reversals, at the
 * cost each movement moved at. Decision 1: turnover uses this physical figure.
 */
export const COGS_VALUE = `(CASE WHEN m.movement_type IN ('sale','sale_reversal','sale_return')
    THEN (CASE WHEN m.direction = 'out' THEN 1 ELSE -1 END) * m.quantity * m.unit_cost ELSE 0 END)`;

/**
 * Movements that age stock (decision 3, as Product 360): a sales issue or a
 * component consumed by production. Transfers, adjustments and made-to-order
 * moves never reset the clock. Needs `MOVEMENT_JOINS`.
 */
export const AGING_OUT = `(m.direction = 'out' AND (m.movement_type = 'sale'
    OR (m.movement_type = 'manufacturing' AND m.source_type = 'manufacturing' AND (mo.product_id IS NULL OR mo.product_id <> m.product_id))))`;

/**
 * Receipts from outside stock (opening balance, purchase, production output):
 * the aging clock's start for a product that was never sold or consumed
 * (decision 3), so fresh stock is not reported as non-moving. Needs `MOVEMENT_JOINS`.
 */
export const AGING_IN = `(m.direction = 'in' AND (m.movement_type IN ('opening', 'purchase')
    OR (m.movement_type = 'manufacturing' AND m.source_type = 'manufacturing' AND mo.product_id = m.product_id)))`;

/**
 * SQL twin of `stockStatus()` for one balance row: `q` = on-hand, `r` = reserved,
 * thresholds from product alias `p`. Keep both in step.
 */
export function statusSql(q: string, r: string, p = 'p'): string {
  const avail = `(${q} - GREATEST(${r}, 0))`;
  const reorder = `(CASE WHEN ${p}.reorder_point > 0 THEN ${p}.reorder_point ELSE ${p}.min_quantity END)`;
  return `(CASE
    WHEN ${q} < -0.0005 THEN 'negative'
    WHEN ${avail} <= 0.0005 THEN 'out'
    WHEN ${p}.min_quantity > 0 AND ${avail} <= ${p}.min_quantity + 0.0005 THEN 'critical'
    WHEN ${reorder} > 0 AND ${avail} <= ${reorder} + 0.0005 THEN 'low'
    WHEN ${p}.max_quantity > 0 AND ${q} > ${p}.max_quantity + 0.0005 THEN 'over'
    ELSE 'ok' END)`;
}

/**
 * A movement that is a real inflow / outflow of the scope (not stock moving
 * inside it): neither a transfer leg whose other warehouse is in scope, nor a
 * made-to-order reclass pair. `it` = `internalTransfer()`. Needs `TRANSFER_JOINS`.
 */
export function flowSql(it: SqlPart): string {
  return `NOT (${it.sql} OR (m.movement_type = 'manufacturing' AND m.source_type = 'sales_return'))`;
}

/**
 * Stock used up — a sales issue or a component consumed by production (the
 * aging "out" events) — signed: their reversals and returns count back. Drives
 * usage rates (reorder, coverage). Needs `MOVEMENT_JOINS`.
 */
export const USAGE_QTY = `(CASE
    WHEN m.movement_type IN ('sale','sale_reversal','sale_return') THEN (CASE WHEN m.direction = 'out' THEN m.quantity ELSE -m.quantity END)
    WHEN m.movement_type = 'manufacturing' AND m.source_type = 'manufacturing' AND (mo.product_id IS NULL OR mo.product_id <> m.product_id)
      THEN (CASE WHEN m.direction = 'out' THEN m.quantity ELSE -m.quantity END)
    ELSE 0 END)`;

/**
 * Raw material consumed by production, as the manufacturing dashboard counts
 * it: a component issued (out) to an order, less what came back in — but an
 * in counts only for a material the order actually drew from stock (material
 * bought straight onto the order and released is not a return). Needs `MOVEMENT_JOINS`.
 */
export const CONSUMPTION_ROW = `(m.movement_type = 'manufacturing' AND m.source_type = 'manufacturing' AND mo.id IS NOT NULL AND mo.product_id <> m.product_id
    AND (m.direction = 'out' OR EXISTS (SELECT 1 FROM stock_movements x
         WHERE x.source_type = 'manufacturing' AND x.source_id = m.source_id AND x.product_id = m.product_id AND x.direction = 'out')))`;
