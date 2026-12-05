import { Injectable, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { BranchScope } from '../../common/utils/branch-scope.util';
import { businessToday } from '../../common/utils/business-date.util';
import { Product } from '../product/entities/product.entity';
import { ProductIncomeReportService } from '../accounting-report/product-income-report.service';
import { ProductIncomeQueryDto } from '../accounting-report/dto/product-income-query.dto';
import { bucketEnd, bucketFor, bucketKey, bucketKeys, compareWindow, daysBetween, shiftIso } from '../financial-center/financial-center-math';
import type { Bucket, CompareMode } from '../financial-center/financial-center-math';
import { Product360QueryDto } from './dto/product-360-query.dto';
import { Flows, MovementGroup, classifyFlows, coverDays, movementClass, round2, round3 } from './product-360-math';

type Range = { from: string; to: string };
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- raw SQL rows
type Row = Record<string, any>;
const n = (v: unknown): number => Number(v) || 0;

/** Outflow window for stock cover / movement status (days). */
const COVER_WINDOW = 90;

export interface SalesFigures {
  invoicedQty: number;
  returnedQty: number;
  netQty: number;
  grossRevenue: number;
  returns: number;
  netRevenue: number;
  cogs: number | null;
  grossProfit: number | null;
  grossMargin: number | null;
  cogsAvailable: boolean;
  cogsCoveragePct: number | null;
  averageSellingPrice: number | null;
}

/**
 * Product 360° — read-only analysis of one product. Stock and quantities come
 * from the stock ledger (`stock_movements`, append-only, posted documents
 * only) and the balances (`warehouse_stock`); revenue, COGS and profit reuse
 * the product income report, which reconciles with the COGS ledger.
 * Branch scope: stock through the warehouse's branch, documents through their
 * own branch.
 */
@Injectable()
export class Product360Service {
  constructor(
    private readonly dataSource: DataSource,
    private readonly income: ProductIncomeReportService,
  ) {}

  // ── overview ───────────────────────────────────────────
  async overview(productId: string, q: Product360QueryDto, scope: BranchScope, canFinance: boolean) {
    const product = await this.product(productId);
    const range: Range = { from: q.dateFrom, to: q.dateTo };
    const cmp = this.compare(q);
    const [flows, prevFlows, stock, production, sold, prevSold, status] = await Promise.all([
      this.flows(productId, range, q, scope),
      cmp ? this.flows(productId, cmp, q, scope) : Promise.resolve(null),
      this.stockTotals(productId, q, scope),
      this.production(productId, q, scope),
      this.soldQuantities(productId, range, q, scope),
      cmp ? this.soldQuantities(productId, cmp, q, scope) : Promise.resolve(null),
      this.movementStatus(productId, q, scope),
    ]);
    let sales: { current: SalesFigures; previous: SalesFigures | null } | null = null;
    if (canFinance) {
      const [cur, prev] = await Promise.all([this.salesFigures(productId, range, q, scope), cmp ? this.salesFigures(productId, cmp, q, scope) : Promise.resolve(null)]);
      sales = { current: cur, previous: prev };
    }
    const overstock = product.maxQuantity > 0 && stock.onHand > product.maxQuantity;
    const cover = coverDays(stock.onHand, status.outflow, COVER_WINDOW);
    return {
      product: this.header(product),
      costingMethod: 'weighted_average' as const,
      period: range,
      comparison: cmp ? { mode: q.compare ?? 'previous', ...cmp } : null,
      flows: { current: flows, previous: prevFlows },
      sold: { current: sold, previous: prevSold },
      stock,
      production,
      sales,
      status: {
        lastOutDate: status.lastOutDate,
        daysSinceLastOut: status.daysSinceLastOut,
        movementClass: product.trackInventory ? movementClass(stock.onHand, status.daysSinceLastOut) : null,
        coverDays: cover,
        overstock: overstock || (cover != null && cover > 180),
        belowReorder: product.reorderPoint > 0 && stock.available <= product.reorderPoint,
      },
    };
  }

  // ── stock analysis ─────────────────────────────────────
  async stock(productId: string, q: Product360QueryDto, scope: BranchScope) {
    await this.product(productId);
    const range: Range = { from: q.dateFrom, to: q.dateTo };
    const rows = await this.warehouseRows(productId, q, scope);
    const byBranch = new Map<string, { branchId: string | null; branchName: string; onHand: number; value: number }>();
    for (const r of rows) {
      const k = r.branchId ?? '';
      const b = byBranch.get(k) ?? { branchId: r.branchId, branchName: r.branchName ?? '', onHand: 0, value: 0 };
      b.onHand = round3(b.onHand + r.onHand);
      b.value = round2(b.value + r.value);
      byBranch.set(k, b);
    }
    return {
      warehouses: rows,
      byBranch: [...byBranch.values()].sort((a, b) => b.value - a.value),
      trend: await this.trend(productId, range, q, scope),
    };
  }

  // ── helpers ────────────────────────────────────────────
  private async product(id: string): Promise<Product> {
    const p = await this.dataSource.getRepository(Product).findOne({ where: { id }, relations: { category: true, brand: true, unit: true, images: true } });
    if (!p) throw new NotFoundException('لم يتم العثور على المنتج');
    return p;
  }

  private header(p: Product) {
    const images = [...(p.images ?? [])].sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.displayOrder - b.displayOrder);
    return {
      id: p.id,
      code: p.code,
      barcode: p.barcode,
      name: p.name,
      nameEn: p.nameEn,
      categoryName: p.category?.name ?? null,
      brandName: p.brand?.name ?? null,
      unitName: p.unit?.name ?? null,
      productType: p.productType,
      trackInventory: p.trackInventory,
      isManufactured: p.isManufactured,
      isActive: p.isActive,
      sellingPrice: n(p.sellingPrice),
      costPrice: n(p.costPrice),
      minQuantity: n(p.minQuantity),
      maxQuantity: n(p.maxQuantity),
      reorderPoint: n(p.reorderPoint),
      imageUrl: images[0]?.url ?? null,
    };
  }

  private compare(q: Product360QueryDto): Range | null {
    return compareWindow(q.dateFrom, q.dateTo, (q.compare ?? 'previous') as CompareMode, { from: q.compareFrom, to: q.compareTo });
  }

  /** Warehouse filter SQL (alias `w`): branch scope, branch, warehouse. */
  private whereWarehouse(q: Product360QueryDto, scope: BranchScope, params: unknown[]): string {
    let sql = '';
    if (scope) {
      if (!scope.length) return ' AND 1 = 0';
      sql += ' AND w.branch_id IN (?)';
      params.push(scope);
    }
    if (q.branchId) {
      sql += ' AND w.branch_id = ?';
      params.push(q.branchId);
    }
    if (q.warehouseId) {
      sql += ' AND w.id = ?';
      params.push(q.warehouseId);
    }
    return sql;
  }

  /** Document filter SQL on a document's own branch column (`col`). */
  private whereBranch(col: string, q: Product360QueryDto, scope: BranchScope, params: unknown[]): string {
    let sql = '';
    if (scope) {
      if (!scope.length) return ' AND 1 = 0';
      sql += ` AND ${col} IN (?)`;
      params.push(scope);
    }
    if (q.branchId) {
      sql += ` AND ${col} = ?`;
      params.push(q.branchId);
    }
    return sql;
  }

  private async movementGroups(productId: string, range: Range, q: Product360QueryDto, scope: BranchScope): Promise<MovementGroup[]> {
    const params: unknown[] = [productId, range.from, range.to];
    const where = this.whereWarehouse(q, scope, params);
    const rows = (await this.dataSource.query(
      `SELECT m.movement_type AS movementType, m.direction, m.source_type AS sourceType,
              (m.source_type = 'manufacturing' AND mo.product_id = m.product_id) AS ownOrder,
              SUM(m.quantity) AS quantity, SUM(m.quantity * m.unit_cost) AS value
         FROM stock_movements m
         JOIN warehouses w ON w.id = m.warehouse_id
         LEFT JOIN manufacturing_orders mo ON m.source_type = 'manufacturing' AND mo.id = m.source_id
        WHERE m.product_id = ? AND m.movement_date BETWEEN ? AND ?${where}
        GROUP BY 1, 2, 3, 4`,
      params,
    )) as Row[];
    return rows.map((r) => ({ movementType: r.movementType, direction: r.direction, sourceType: r.sourceType, ownOrder: n(r.ownOrder) === 1, quantity: n(r.quantity), value: n(r.value) }));
  }

  private async flows(productId: string, range: Range, q: Product360QueryDto, scope: BranchScope): Promise<Flows> {
    return classifyFlows(await this.movementGroups(productId, range, q, scope));
  }

  /** Current balances of the filtered warehouses. Available excludes made-to-order units (held for a customer). */
  private async stockTotals(productId: string, q: Product360QueryDto, scope: BranchScope) {
    const rows = await this.warehouseRows(productId, q, scope);
    const sum = (f: (r: (typeof rows)[number]) => number) => rows.reduce((s, r) => s + f(r), 0);
    const onHand = round3(sum((r) => r.onHand));
    const value = round2(sum((r) => r.value));
    return {
      onHand,
      regular: round3(sum((r) => r.regular)),
      madeToOrder: round3(sum((r) => r.madeToOrder)),
      reserved: round3(sum((r) => r.reserved)),
      available: round3(sum((r) => r.available)),
      value,
      averageCost: onHand > 0.0005 ? round2(value / onHand) : null,
      warehouses: rows.filter((r) => Math.abs(r.onHand) > 0.0005).length,
    };
  }

  private async warehouseRows(productId: string, q: Product360QueryDto, scope: BranchScope) {
    const params: unknown[] = [productId, productId];
    const where = this.whereWarehouse(q, scope, params);
    const rows = (await this.dataSource.query(
      `SELECT w.id AS warehouseId, w.name AS warehouseName, w.branch_id AS branchId, b.name AS branchName,
              ws.quantity, ws.reserved_quantity AS reserved, ws.avg_cost AS avgCost, ws.mto_quantity AS mto, ws.mto_value AS mtoValue,
              DATE_FORMAT(lm.last_date, '%Y-%m-%d') AS lastMovementDate
         FROM warehouse_stock ws
         JOIN warehouses w ON w.id = ws.warehouse_id
         LEFT JOIN branches b ON b.id = w.branch_id
         LEFT JOIN (SELECT warehouse_id, MAX(movement_date) AS last_date FROM stock_movements WHERE product_id = ? GROUP BY warehouse_id) lm
                ON lm.warehouse_id = ws.warehouse_id
        WHERE ws.product_id = ?${where}
          AND (ws.quantity <> 0 OR ws.reserved_quantity <> 0 OR ws.mto_quantity <> 0 OR lm.last_date IS NOT NULL)
        ORDER BY w.name`,
      params,
    )) as Row[];
    return rows.map((r) => {
      const regular = round3(n(r.quantity));
      const mto = round3(n(r.mto));
      const reserved = round3(n(r.reserved));
      const value = round2(regular * n(r.avgCost) + n(r.mtoValue));
      return {
        warehouseId: r.warehouseId as string,
        warehouseName: r.warehouseName as string,
        branchId: (r.branchId as string | null) ?? null,
        branchName: (r.branchName as string | null) ?? null,
        regular,
        madeToOrder: mto,
        onHand: round3(regular + mto),
        reserved,
        available: round3(regular - reserved),
        averageCost: round2(n(r.avgCost)),
        value,
        lastMovementDate: (r.lastMovementDate as string | null) ?? null,
      };
    });
  }

  /** Quantity and book value at the end of every bucket: opening before `from` + the period's signed movements. */
  private async trend(productId: string, range: Range, q: Product360QueryDto, scope: BranchScope) {
    const bucket: Bucket = bucketFor(range.from, range.to);
    const p1: unknown[] = [productId, range.from];
    const w1 = this.whereWarehouse(q, scope, p1);
    const [open] = (await this.dataSource.query(
      `SELECT COALESCE(SUM(CASE WHEN m.direction = 'in' THEN m.quantity ELSE -m.quantity END), 0) AS qty,
              COALESCE(SUM(CASE WHEN m.direction = 'in' THEN 1 ELSE -1 END * m.quantity * m.unit_cost), 0) AS value
         FROM stock_movements m JOIN warehouses w ON w.id = m.warehouse_id
        WHERE m.product_id = ? AND m.movement_date < ?${w1}`,
      p1,
    )) as Row[];
    const p2: unknown[] = [productId, range.from, range.to];
    const w2 = this.whereWarehouse(q, scope, p2);
    const rows = (await this.dataSource.query(
      `SELECT DATE_FORMAT(m.movement_date, '%Y-%m-%d') AS d,
              SUM(CASE WHEN m.direction = 'in' THEN m.quantity ELSE -m.quantity END) AS qty,
              SUM(CASE WHEN m.direction = 'in' THEN 1 ELSE -1 END * m.quantity * m.unit_cost) AS value
         FROM stock_movements m JOIN warehouses w ON w.id = m.warehouse_id
        WHERE m.product_id = ? AND m.movement_date BETWEEN ? AND ?${w2}
        GROUP BY 1`,
      p2,
    )) as Row[];
    const delta = new Map<string, { qty: number; value: number }>();
    for (const r of rows) {
      const k = bucketKey(r.d, bucket);
      const c = delta.get(k) ?? { qty: 0, value: 0 };
      c.qty += n(r.qty);
      c.value += n(r.value);
      delta.set(k, c);
    }
    let qty = n(open?.qty);
    let value = n(open?.value);
    const points = bucketKeys(range.from, range.to, bucket).map((k) => {
      const d = delta.get(k);
      qty += d?.qty ?? 0;
      value += d?.value ?? 0;
      return { bucket: k, end: bucketEnd(k, bucket, range.to), quantity: round3(qty), value: round2(value) };
    });
    return { bucket, opening: { quantity: round3(n(open?.qty)), value: round2(n(open?.value)) }, points };
  }

  /** Orders not produced yet (planned, not physical): not started (new) / in progress, and late ones. */
  private async production(productId: string, q: Product360QueryDto, scope: BranchScope) {
    const params: unknown[] = [businessToday(), productId];
    let where = this.whereBranch('mo.branch_id', q, scope, params);
    if (q.warehouseId) {
      where += ' AND mo.warehouse_id = ?';
      params.push(q.warehouseId);
    }
    const rows = (await this.dataSource.query(
      `SELECT mo.status, COUNT(*) AS orders, COALESCE(SUM(mo.quantity), 0) AS qty,
              COALESCE(SUM(CASE WHEN mo.delivery_date IS NOT NULL AND mo.delivery_date < ? THEN mo.quantity ELSE 0 END), 0) AS lateQty
         FROM manufacturing_orders mo
        WHERE mo.product_id = ? AND mo.deleted_at IS NULL AND mo.status IN ('new', 'in_progress')${where}
        GROUP BY mo.status`,
      params,
    )) as Row[];
    const of = (s: string) => rows.find((r) => r.status === s);
    const notStarted = round3(n(of('new')?.qty));
    const inProgress = round3(n(of('in_progress')?.qty));
    return {
      notStarted,
      inProgress,
      total: round3(notStarted + inProgress),
      orders: rows.reduce((s, r) => s + n(r.orders), 0),
      lateQuantity: round3(rows.reduce((s, r) => s + n(r.lateQty), 0)),
    };
  }

  /** Invoiced (posted invoices, invoice date) and returned (posted returns, return date) quantities. */
  private async soldQuantities(productId: string, range: Range, q: Product360QueryDto, scope: BranchScope) {
    const p1: unknown[] = [productId, range.from, range.to];
    let w1 = this.whereBranch('si.branch_id', q, scope, p1);
    if (q.warehouseId) {
      w1 += ' AND COALESCE(ii.warehouse_id, si.warehouse_id) = ?';
      p1.push(q.warehouseId);
    }
    const p2: unknown[] = [productId, range.from, range.to];
    let w2 = this.whereBranch('sr.branch_id', q, scope, p2);
    if (q.warehouseId) {
      w2 += ' AND COALESCE(ri.warehouse_id, sr.warehouse_id) = ?';
      p2.push(q.warehouseId);
    }
    const [[inv], [ret]] = (await Promise.all([
      this.dataSource.query(
        `SELECT COALESCE(SUM(ii.quantity), 0) AS qty, COUNT(DISTINCT si.id) AS invoices
           FROM sales_invoice_items ii JOIN sales_invoices si ON si.id = ii.sales_invoice_id AND si.deleted_at IS NULL
          WHERE ii.product_id = ? AND si.status = 'posted' AND si.invoice_date BETWEEN ? AND ?${w1}`,
        p1,
      ),
      this.dataSource.query(
        `SELECT COALESCE(SUM(ri.quantity), 0) AS qty
           FROM sales_return_items ri JOIN sales_returns sr ON sr.id = ri.sales_return_id AND sr.deleted_at IS NULL
          WHERE ri.product_id = ? AND sr.status = 'posted' AND sr.return_date BETWEEN ? AND ?${w2}`,
        p2,
      ),
    ])) as Row[][];
    const invoiced = round3(n(inv?.qty));
    const returned = round3(n(ret?.qty));
    return { invoiced, returned, net: round3(invoiced - returned), invoices: n(inv?.invoices) };
  }

  /** Revenue, COGS and profit for one product — the product income report (ledger-reconciled) for this range. */
  private async salesFigures(productId: string, range: Range, q: Product360QueryDto, scope: BranchScope): Promise<SalesFigures> {
    const query = Object.assign(new ProductIncomeQueryDto(), {
      preset: 'custom',
      from: range.from,
      to: range.to,
      productId,
      branchId: q.branchId,
      warehouseId: q.warehouseId,
      page: 1,
      perPage: 1,
    });
    const r = await this.income.summary(query, scope);
    const s = r.summary;
    return {
      invoicedQty: s.quantitySold,
      returnedQty: s.quantityReturned,
      netQty: s.netQuantity,
      grossRevenue: s.grossRevenue,
      returns: s.returns,
      netRevenue: s.netRevenue,
      cogs: s.cogs,
      grossProfit: s.grossProfit,
      grossMargin: s.grossMargin,
      cogsAvailable: s.cogsAvailable,
      cogsCoveragePct: s.cogsCoveragePct,
      averageSellingPrice: Math.abs(s.netQuantity) > 0.0005 ? round2(s.netRevenue / s.netQuantity) : null,
    };
  }

  /** Last OUT movement (sale / delivery / component consumption) and the outflow of the last 90 days. */
  private async movementStatus(productId: string, q: Product360QueryDto, scope: BranchScope) {
    const today = businessToday();
    const since = shiftIso(today, -COVER_WINDOW + 1);
    const params: unknown[] = [since, productId];
    const where = this.whereWarehouse(q, scope, params);
    const [r] = (await this.dataSource.query(
      `SELECT DATE_FORMAT(MAX(m.movement_date), '%Y-%m-%d') AS lastOut,
              COALESCE(SUM(CASE WHEN m.movement_date >= ? THEN m.quantity ELSE 0 END), 0) AS outflow
         FROM stock_movements m JOIN warehouses w ON w.id = m.warehouse_id
         LEFT JOIN manufacturing_orders mo ON m.source_type = 'manufacturing' AND mo.id = m.source_id
        WHERE m.product_id = ? AND m.direction = 'out'
          AND (m.movement_type = 'sale'
               OR (m.movement_type = 'manufacturing' AND m.source_type = 'manufacturing' AND (mo.product_id IS NULL OR mo.product_id <> m.product_id)))${where}`,
      params,
    )) as Row[];
    const lastOutDate = (r?.lastOut as string | null) ?? null;
    return { lastOutDate, daysSinceLastOut: lastOutDate ? daysBetween(lastOutDate, today) : null, outflow: n(r?.outflow) };
  }
}
