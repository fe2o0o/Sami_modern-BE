import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { BranchScope } from '../../common/utils/branch-scope.util';
import { businessToday } from '../../common/utils/business-date.util';
import { FinancialCenterLedgerService } from '../financial-center/financial-center-ledger.service';
import { categorySubtreeIds } from '../product-category/category-subtree.util';
import { Grouping, autoGrouping, groupKeys } from '../sales-dashboard/sales-dashboard-math';
import { InventoryDashboardQueryDto, LowStockBasis, StockLevelSort, StockStatus } from './dto/inventory-dashboard-query.dto';
import {
  DayDelta,
  EPS,
  QTY_EPS,
  averageInventory,
  compareValues,
  daysBetween,
  movementClass,
  round2,
  round3,
  runningAt,
  share,
  stockStatus,
  turnover,
  valueSeries,
} from './inventory-dashboard-math';
import {
  AGING_IN,
  AGING_OUT,
  COGS_VALUE,
  InventoryFilter,
  MOVEMENT_JOINS,
  SIGNED_QTY,
  SIGNED_VALUE,
  STOCK_PRODUCT,
  TRANSFER_JOINS,
  internalTransfer,
  num,
  productWhere,
  scopeWhere,
  statusSql,
} from './inventory-dashboard-sql';

type Row = Record<string, unknown>;

/** One product in one warehouse as of a date: quantity (regular + made-to-order) and value. */
interface Position {
  productId: string;
  warehouseId: string;
  qty: number;
  value: number;
  type: string;
  categoryId: string | null;
  category: string | null;
  categoryEn: string | null;
  unitId: string | null;
  warehouse: string;
  branchId: string | null;
  branch: string | null;
}

interface UnitName {
  id: string | null;
  name: string | null;
  nameEn: string | null;
}

const STATUS_ORDER: StockStatus[] = ['negative', 'out', 'critical', 'low', 'over', 'ok'];

/** Stock levels table: sortable columns → SQL (whitelisted by the DTO). */
const SORT_SQL: Record<StockLevelSort, string> = {
  code: 'p.code',
  name: 'p.name',
  category: 'c.name',
  warehouse: 'w.name',
  onHand: 'ws.quantity',
  reserved: 'ws.reserved_quantity',
  available: '(ws.quantity - GREATEST(ws.reserved_quantity, 0))',
  avgCost: 'ws.avg_cost',
  value: '(ws.quantity * ws.avg_cost + ws.mto_value)',
  lastMovement: 'lastMovement',
  status: `FIELD(status, ${STATUS_ORDER.map((s) => `'${s}'`).join(', ')})`,
};

/**
 * Inventory dashboard — server-side aggregates over the stock ledger
 * (`stock_movements`, immutable, posted documents only) and the live balances
 * (`warehouse_stock`, weighted-average cost per warehouse). Rules:
 *  - value = quantity × average cost + made-to-order value (never selling price)
 *  - a past date's balance is rebuilt from the ledger: Σ in − Σ out at the cost
 *    each movement moved at; today's comes from the live balances
 *  - reservations have no history: reserved / available / thresholds are "now"
 *  - quantities are never summed across units of measure (decision 2)
 */
@Injectable()
export class InventoryDashboardService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly ledger: FinancialCenterLedgerService,
  ) {}

  // =========================================================
  // OVERVIEW
  // =========================================================
  async overview(q: InventoryDashboardQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    const grouping: Grouping = q.grouping ?? autoGrouping(w.from, w.to);
    const today = businessToday();
    // Balances are "as of" the period end, never past today.
    const asOf = w.to < today ? w.to : today;
    const cmpAsOf = w.compare ? (w.compare.to < today ? w.compare.to : today) : null;
    const f = await this.filter(q);
    const basis: LowStockBasis = q.lowStockBasis ?? 'warehouse';

    const [pos, cmpPos, series, cmpSeries, flows, cmpFlows, now, units] = await Promise.all([
      this.positions(asOf, f, scope),
      cmpAsOf ? this.positions(cmpAsOf, f, scope) : Promise.resolve(null),
      this.series(w.from, asOf, f, scope),
      w.compare && cmpAsOf ? this.series(w.compare.from, cmpAsOf, f, scope) : Promise.resolve(null),
      asOf >= w.from ? this.flows(w.from, asOf, f, scope) : Promise.resolve({ cogs: 0, count: 0 }),
      w.compare && cmpAsOf && cmpAsOf >= w.compare.from ? this.flows(w.compare.from, cmpAsOf, f, scope) : Promise.resolve(null),
      this.now(f, scope, basis, today),
      this.units(),
    ]);

    const total = (ps: Position[]) => round2(ps.reduce((s, p) => s + p.value, 0));
    const inStock = (ps: Position[]) => {
      const qty = new Map<string, number>();
      for (const p of ps) qty.set(p.productId, (qty.get(p.productId) ?? 0) + p.qty);
      return [...qty.values()].filter((v) => v > QTY_EPS).length;
    };
    const value = total(pos);
    const cmpValue = cmpPos ? total(cmpPos) : null;

    // Turnover over the elapsed part of each period (decision 1: physical COGS).
    const turn = (from: string, end: string, s: { opening: number; deltas: DayDelta[] } | null, cogs: number) => {
      if (!s || end < from) return null;
      const avg = averageInventory(s.opening, s.deltas, from, end);
      const days = daysBetween(from, end) + 1;
      return { cogs: round2(cogs), averageInventory: avg.average, days, ...turnover(cogs, avg.average, days) };
    };
    const curTurn = turn(w.from, asOf, series, flows.cogs);
    const prevTurn = w.compare && cmpAsOf ? turn(w.compare.from, cmpAsOf, cmpSeries, cmpFlows?.cogs ?? 0) : null;

    // The ledger rebuilt to today must equal the live balances; any gap is shown in the help.
    const ledgerToday = asOf === today ? runningAt(series.opening, series.deltas, [today])[0] : null;

    const keys = groupKeys(w.from, w.to, grouping);
    const curValues = valueSeries(series.opening, series.deltas, keys, grouping, w.to, asOf);
    const prevKeys = w.compare ? groupKeys(w.compare.from, w.compare.to, grouping) : [];
    const prevValues = cmpSeries && w.compare && cmpAsOf ? valueSeries(cmpSeries.opening, cmpSeries.deltas, prevKeys, grouping, w.compare.to, cmpAsOf) : [];

    const unitName = (id: string | null) => units.get(id ?? '') ?? { id, name: null, nameEn: null };
    const byUnit = (ps: Position[]) => {
      const m = new Map<string, number>();
      for (const p of ps) m.set(p.unitId ?? '', (m.get(p.unitId ?? '') ?? 0) + p.qty);
      return m;
    };
    const curUnits = byUnit(pos);
    const prevUnits = cmpPos ? byUnit(cmpPos) : null;
    const unitKeys = [...new Set([...curUnits.keys(), ...(prevUnits?.keys() ?? [])])];

    return {
      period: { from: w.from, to: w.to },
      compare: w.compare,
      grouping,
      asOf,
      compareAsOf: cmpAsOf,
      live: asOf === today,
      costingMethod: 'weighted_average' as const,
      lowStockBasis: basis,
      kpis: {
        inventoryValue: compareValues(value, cmpValue),
        productsInStock: compareValues(inStock(pos), cmpPos ? inStock(cmpPos) : null),
        activeProducts: now.activeProducts,
        movements: compareValues(flows.count, cmpFlows ? cmpFlows.count : null),
        cogs: curTurn ? compareValues(curTurn.cogs, prevTurn?.cogs ?? null) : null,
        averageInventory: curTurn ? compareValues(curTurn.averageInventory, prevTurn?.averageInventory ?? null) : null,
        turnover: curTurn ? { value: curTurn.turnover, previous: prevTurn?.turnover ?? null } : null,
        dio: curTurn ? { value: curTurn.dio, previous: prevTurn?.dio ?? null, days: curTurn.days } : null,
      },
      /** On-hand per unit of measure as of the period end (regular + made-to-order). */
      onHand: unitKeys
        .map((k) => ({ ...this.unitOut(unitName(k || null)), quantity: round3(curUnits.get(k) ?? 0), previous: prevUnits ? round3(prevUnits.get(k) ?? 0) : null }))
        .filter((u) => Math.abs(u.quantity) > QTY_EPS || Math.abs(u.previous ?? 0) > QTY_EPS),
      /** Current figures only — reservations and thresholds have no history. */
      now: {
        ...now.figures,
        perUnit: now.perUnit.map((u) => ({ ...this.unitOut(unitName(u.unitId)), ...u.totals })),
        // Live balances (asOf = today) − the ledger rebuilt to today: ~0 when the two agree.
        ledgerGap: ledgerToday == null ? null : round2(value - ledgerToday),
      },
      trend: keys.map((k, i) => ({ bucket: k, value: curValues[i], previous: prevValues[i] ?? null })),
      byWarehouse: this.group(pos, (p) => p.warehouseId, (p) => ({ id: p.warehouseId, name: p.warehouse, branchId: p.branchId, branch: p.branch }), value),
      byBranch: this.group(pos, (p) => p.branchId ?? '', (p) => ({ id: p.branchId, name: p.branch }), value),
      byCategory: this.group(pos, (p) => p.categoryId ?? '', (p) => ({ id: p.categoryId, name: p.category, nameEn: p.categoryEn }), value),
      byType: this.group(pos, (p) => p.type, (p) => ({ type: p.type }), value),
    };
  }

  // =========================================================
  // STOCK LEVELS — one row per product × warehouse, now
  // =========================================================
  async stockLevels(q: InventoryDashboardQueryDto, scope: BranchScope) {
    const f = await this.filter(q);
    const s = scopeWhere(f, scope);
    const page = q.page ?? 1;
    const perPage = q.perPage ?? 25;
    const status = statusSql('ws.quantity', 'ws.reserved_quantity');
    const where: string[] = [];
    const params: unknown[] = [...s.params];
    if (q.search?.trim()) {
      where.push('(p.code LIKE ? OR p.name LIKE ? OR p.name_en LIKE ? OR p.barcode LIKE ?)');
      const like = `%${q.search.trim()}%`;
      params.push(like, like, like, like);
    }
    const base = `
      FROM warehouse_stock ws
      JOIN warehouses w ON w.id = ws.warehouse_id
      JOIN products p ON p.id = ws.product_id
      LEFT JOIN product_categories c ON c.id = p.category_id
      LEFT JOIN units u ON u.id = p.unit_id
      LEFT JOIN branches b ON b.id = w.branch_id
      WHERE ${STOCK_PRODUCT}${s.sql}${where.length ? ` AND ${where.join(' AND ')}` : ''}`;
    const statusFilter = q.status ? ` AND ${status} = ?` : '';
    const statusParams = q.status ? [q.status] : [];
    const order = `${SORT_SQL[q.sortField ?? 'value']} ${q.sortOrder === 'asc' ? 'ASC' : 'DESC'}, p.code ASC, w.name ASC`;

    const [rows, totals, counts] = await Promise.all([
      this.dataSource.query(
        `SELECT ws.product_id productId, ws.warehouse_id warehouseId, p.code, p.name, p.name_en nameEn, p.barcode, p.product_type type,
                p.category_id categoryId, c.name category, c.name_en categoryEn, p.unit_id unitId, u.name unit, u.name_en unitEn,
                w.name warehouse, w.branch_id branchId, b.name branch, p.is_active active,
                ws.quantity onHand, ws.reserved_quantity reserved, ws.mto_quantity mtoQuantity, ws.mto_value mtoValue, ws.avg_cost avgCost,
                p.min_quantity minQuantity, p.max_quantity maxQuantity, p.reorder_point reorderPoint,
                (SELECT DATE_FORMAT(MAX(sm.movement_date), '%Y-%m-%d') FROM stock_movements sm
                  WHERE sm.product_id = ws.product_id AND sm.warehouse_id = ws.warehouse_id) lastMovement,
                ${status} status
           ${base}${statusFilter}
          ORDER BY ${order}
          LIMIT ? OFFSET ?`,
        [...params, ...statusParams, perPage, (page - 1) * perPage],
      ) as Promise<Row[]>,
      this.dataSource.query(
        `SELECT COUNT(*) n, COALESCE(SUM(ws.quantity * ws.avg_cost + ws.mto_value), 0) value
           ${base}${statusFilter}`,
        [...params, ...statusParams],
      ) as Promise<Row[]>,
      this.dataSource.query(`SELECT ${status} status, COUNT(*) n ${base} GROUP BY status`, params) as Promise<Row[]>,
    ]);

    const items = rows.map((r) => {
      const onHand = round3(num(r.onHand));
      const reserved = round3(num(r.reserved));
      const avgCost = num(r.avgCost);
      const mtoValue = round2(num(r.mtoValue));
      return {
        productId: r.productId as string,
        warehouseId: r.warehouseId as string,
        code: r.code as string,
        name: r.name as string,
        nameEn: (r.nameEn as string | null) ?? null,
        barcode: (r.barcode as string | null) ?? null,
        type: r.type as string,
        categoryId: (r.categoryId as string | null) ?? null,
        category: (r.category as string | null) ?? null,
        categoryEn: (r.categoryEn as string | null) ?? null,
        unitId: (r.unitId as string | null) ?? null,
        unit: (r.unit as string | null) ?? null,
        unitEn: (r.unitEn as string | null) ?? null,
        warehouse: r.warehouse as string,
        branchId: (r.branchId as string | null) ?? null,
        branch: (r.branch as string | null) ?? null,
        active: num(r.active) === 1,
        onHand,
        reserved,
        available: round3(onHand - Math.max(0, reserved)),
        madeToOrder: round3(num(r.mtoQuantity)),
        madeToOrderValue: mtoValue,
        avgCost: round2(avgCost),
        value: round2(onHand * avgCost + mtoValue),
        minQuantity: round3(num(r.minQuantity)),
        maxQuantity: round3(num(r.maxQuantity)),
        reorderPoint: round3(num(r.reorderPoint)),
        lastMovement: (r.lastMovement as string | null) ?? null,
        status: r.status as StockStatus,
      };
    });
    const statusCounts = Object.fromEntries(STATUS_ORDER.map((st) => [st, 0])) as Record<StockStatus, number>;
    for (const c of counts) statusCounts[c.status as StockStatus] = num(c.n);
    // A plain object, not { items, meta }: the response envelope would drop the summary.
    return { rows: items, total: num(totals[0]?.n), page, perPage, summary: { value: round2(num(totals[0]?.value)), statusCounts } };
  }

  // =========================================================
  // BUILDING BLOCKS
  // =========================================================
  private async filter(q: InventoryDashboardQueryDto): Promise<InventoryFilter> {
    return {
      branchId: q.branchId,
      warehouseId: q.warehouseId,
      productId: q.productId,
      productType: q.productType,
      categoryIds: await categorySubtreeIds(this.dataSource.manager, q.categoryId),
    };
  }

  /**
   * Every product × warehouse in scope as of `asOf`. Today → the live balances
   * (the authoritative figure); a past date → rebuilt from the ledger.
   */
  private async positions(asOf: string, f: InventoryFilter, scope: BranchScope): Promise<Position[]> {
    const s = scopeWhere(f, scope);
    const live = asOf >= businessToday();
    const agg = live
      ? `SELECT ws.product_id pid, ws.warehouse_id wid, ws.quantity + ws.mto_quantity qty, ws.quantity * ws.avg_cost + ws.mto_value value
           FROM warehouse_stock ws JOIN warehouses w ON w.id = ws.warehouse_id JOIN products p ON p.id = ws.product_id
          WHERE 1 = 1${s.sql}`
      : `SELECT m.product_id pid, m.warehouse_id wid, SUM(${SIGNED_QTY}) qty, SUM(${SIGNED_VALUE}) value
           FROM stock_movements m JOIN warehouses w ON w.id = m.warehouse_id JOIN products p ON p.id = m.product_id
          WHERE m.movement_date <= ?${s.sql}
          GROUP BY m.product_id, m.warehouse_id`;
    const rows = (await this.dataSource.query(
      `SELECT a.pid productId, a.wid warehouseId, a.qty, a.value, p.product_type type, p.category_id categoryId, c.name category,
              c.name_en categoryEn, p.unit_id unitId, w.name warehouse, w.branch_id branchId, b.name branch
         FROM (${agg}) a
         JOIN products p ON p.id = a.pid
         JOIN warehouses w ON w.id = a.wid
         LEFT JOIN product_categories c ON c.id = p.category_id
         LEFT JOIN branches b ON b.id = w.branch_id`,
      live ? s.params : [asOf, ...s.params],
    )) as Row[];
    return rows
      .map((r) => ({
        productId: r.productId as string,
        warehouseId: r.warehouseId as string,
        qty: num(r.qty),
        value: num(r.value),
        type: r.type as string,
        categoryId: (r.categoryId as string | null) ?? null,
        category: (r.category as string | null) ?? null,
        categoryEn: (r.categoryEn as string | null) ?? null,
        unitId: (r.unitId as string | null) ?? null,
        warehouse: r.warehouse as string,
        branchId: (r.branchId as string | null) ?? null,
        branch: (r.branch as string | null) ?? null,
      }))
      .filter((p) => Math.abs(p.qty) > QTY_EPS || Math.abs(p.value) >= EPS);
  }

  /** Ledger value before `from` (opening) and the net value moved on each day of [from, end]. */
  private async series(from: string, end: string, f: InventoryFilter, scope: BranchScope): Promise<{ opening: number; deltas: DayDelta[] }> {
    const s = scopeWhere(f, scope);
    const rows = (await this.dataSource.query(
      `SELECT CASE WHEN m.movement_date < ? THEN '' ELSE DATE_FORMAT(m.movement_date, '%Y-%m-%d') END d, SUM(${SIGNED_VALUE}) v
         FROM stock_movements m JOIN warehouses w ON w.id = m.warehouse_id JOIN products p ON p.id = m.product_id
        WHERE m.movement_date <= ?${s.sql}
        GROUP BY d`,
      [from, end, ...s.params],
    )) as Row[];
    let opening = 0;
    const deltas: DayDelta[] = [];
    for (const r of rows) {
      if (r.d === '') opening = num(r.v);
      else deltas.push({ d: r.d as string, v: num(r.v) });
    }
    return { opening, deltas };
  }

  /**
   * Flow figures of [from, end]: physical COGS, and the number of movements — a
   * transfer between two warehouses in scope, and a made-to-order out + in pair,
   * each count once.
   */
  private async flows(from: string, end: string, f: InventoryFilter, scope: BranchScope): Promise<{ cogs: number; count: number }> {
    const s = scopeWhere(f, scope);
    const it = internalTransfer(f, scope);
    const [r] = (await this.dataSource.query(
      `SELECT COALESCE(SUM(${COGS_VALUE}), 0) cogs, COUNT(*) n,
              COALESCE(SUM(CASE WHEN m.direction = 'in' AND (${it.sql} OR (m.movement_type = 'manufacturing' AND m.source_type = 'sales_return')) THEN 1 ELSE 0 END), 0) pairs
         FROM stock_movements m JOIN warehouses w ON w.id = m.warehouse_id JOIN products p ON p.id = m.product_id
         ${TRANSFER_JOINS}
        WHERE m.movement_date BETWEEN ? AND ?${s.sql}`,
      [...it.params, from, end, ...s.params],
    )) as Row[];
    return { cogs: num(r?.cogs), count: num(r?.n) - num(r?.pairs) };
  }

  /**
   * Current-state figures from the live balances: available / reserved /
   * made-to-order per unit, threshold statuses (distinct products), negative
   * balances, and slow / non-moving stock (Product 360's rule, decision 3).
   */
  private async now(f: InventoryFilter, scope: BranchScope, basis: LowStockBasis, today: string) {
    const s = scopeWhere(f, scope);
    const pParams: unknown[] = [];
    const pWhere = productWhere(f, 'p', pParams);
    const [rows, products, lastOut] = await Promise.all([
      this.dataSource.query(
        `SELECT ws.product_id pid, ws.warehouse_id wid, p.unit_id unitId, ws.quantity q, ws.reserved_quantity r, ws.mto_quantity mq,
                ws.mto_value mv, ws.avg_cost c, p.min_quantity mn, p.max_quantity mx, p.reorder_point rp
           FROM warehouse_stock ws JOIN warehouses w ON w.id = ws.warehouse_id JOIN products p ON p.id = ws.product_id
          WHERE ${STOCK_PRODUCT}${s.sql}`,
        s.params,
      ) as Promise<Row[]>,
      this.dataSource.query(
        `SELECT p.id, p.is_active active, p.min_quantity mn, p.max_quantity mx, p.reorder_point rp
           FROM products p WHERE p.deleted_at IS NULL AND ${STOCK_PRODUCT}${pWhere}`,
        pParams,
      ) as Promise<Row[]>,
      this.dataSource.query(
        `SELECT m.product_id pid,
                DATE_FORMAT(MAX(CASE WHEN ${AGING_OUT} THEN m.movement_date END), '%Y-%m-%d') lastOut,
                DATE_FORMAT(MAX(CASE WHEN ${AGING_IN} THEN m.movement_date END), '%Y-%m-%d') lastIn
           FROM stock_movements m ${MOVEMENT_JOINS}
          WHERE (${AGING_OUT} OR ${AGING_IN})${s.sql}
          GROUP BY m.product_id`,
        s.params,
      ) as Promise<Row[]>,
    ]);

    const perUnit = new Map<string, { onHand: number; available: number; reserved: number; madeToOrder: number }>();
    const perProduct = new Map<string, { q: number; r: number; value: number }>();
    let mtoValue = 0;
    let negative = 0;
    const statusSets = Object.fromEntries(STATUS_ORDER.map((st) => [st, new Set<string>()])) as Record<StockStatus, Set<string>>;
    const thresholds = new Map(products.map((p) => [p.id as string, { min: num(p.mn), max: num(p.mx), reorderPoint: num(p.rp) }]));

    for (const r of rows) {
      const q = num(r.q);
      const res = num(r.r);
      const unit = (r.unitId as string | null) ?? '';
      const u = perUnit.get(unit) ?? { onHand: 0, available: 0, reserved: 0, madeToOrder: 0 };
      u.onHand += q + num(r.mq);
      u.available += Math.max(0, q - Math.max(0, res));
      u.reserved += res;
      u.madeToOrder += num(r.mq);
      perUnit.set(unit, u);
      const value = q * num(r.c) + num(r.mv);
      mtoValue += num(r.mv);
      if (q < -QTY_EPS) negative++;
      const pid = r.pid as string;
      const pp = perProduct.get(pid) ?? { q: 0, r: 0, value: 0 };
      pp.q += q;
      pp.r += res;
      pp.value += value;
      perProduct.set(pid, pp);
      if (basis === 'warehouse') {
        statusSets[stockStatus(q, res, { min: num(r.mn), max: num(r.mx), reorderPoint: num(r.rp) })].add(pid);
      }
    }
    if (basis === 'company') {
      for (const [pid, pp] of perProduct) {
        const t = thresholds.get(pid) ?? { min: 0, max: 0, reorderPoint: 0 };
        statusSets[stockStatus(pp.q, pp.r, t)].add(pid);
      }
    }
    // A product with no balance in scope counts only when it is expected to be
    // stocked (a minimum or reorder point is set) — else every showroom would
    // report every raw material as "out of stock".
    for (const p of products) {
      const pid = p.id as string;
      if (perProduct.has(pid) || num(p.active) !== 1) continue;
      if (num(p.mn) > 0 || num(p.rp) > 0) statusSets.out.add(pid);
    }

    // Aging clock: the last sale or consumption; never used → the last receipt (decision 3).
    const last = new Map(lastOut.map((r) => [r.pid as string, ((r.lastOut ?? r.lastIn) as string | null) ?? null]));
    const aging = { slow: { count: 0, value: 0 }, nonMoving: { count: 0, value: 0 } };
    for (const [pid, pp] of perProduct) {
      const lastDate = last.get(pid) ?? null;
      const cls = movementClass(pp.q, lastDate ? daysBetween(lastDate, today) : null);
      const bucket = cls === 'slow' ? aging.slow : cls === 'non_moving' ? aging.nonMoving : null;
      if (bucket) {
        bucket.count++;
        bucket.value += pp.value;
      }
    }

    const below = new Set([...statusSets.critical, ...statusSets.low]);
    return {
      activeProducts: products.filter((p) => num(p.active) === 1).length,
      perUnit: [...perUnit.entries()].map(([unitId, t]) => ({
        unitId: unitId || null,
        totals: { onHand: round3(t.onHand), available: round3(t.available), reserved: round3(t.reserved), madeToOrder: round3(t.madeToOrder) },
      })),
      figures: {
        madeToOrderValue: round2(mtoValue),
        outOfStock: statusSets.out.size,
        critical: statusSets.critical.size,
        belowReorder: below.size,
        overstock: statusSets.over.size,
        negative,
        slow: { count: aging.slow.count, value: round2(aging.slow.value) },
        nonMoving: { count: aging.nonMoving.count, value: round2(aging.nonMoving.value) },
        thresholdsSet: products.filter((p) => num(p.mn) > 0 || num(p.mx) > 0 || num(p.rp) > 0).length,
      },
    };
  }

  private async units(): Promise<Map<string, UnitName>> {
    const rows = (await this.dataSource.query(`SELECT id, name, name_en nameEn FROM units`)) as Row[];
    return new Map(rows.map((r) => [r.id as string, { id: r.id as string, name: r.name as string, nameEn: (r.nameEn as string | null) ?? null }]));
  }

  private unitOut(u: UnitName) {
    return { unitId: u.id, unit: u.name, unitEn: u.nameEn };
  }

  /** Value of the positions grouped by a key, largest first, with each group's share of `total`. */
  private group<T extends object>(ps: Position[], key: (p: Position) => string, head: (p: Position) => T, total: number) {
    const m = new Map<string, { head: T; value: number; qtyProducts: Set<string> }>();
    for (const p of ps) {
      const k = key(p);
      const e = m.get(k) ?? { head: head(p), value: 0, qtyProducts: new Set<string>() };
      e.value += p.value;
      if (p.qty > QTY_EPS) e.qtyProducts.add(p.productId);
      m.set(k, e);
    }
    return [...m.values()]
      .map((e) => ({ ...e.head, value: round2(e.value), share: share(e.value, total), products: e.qtyProducts.size }))
      .filter((e) => Math.abs(e.value) >= EPS || e.products > 0)
      .sort((a, b) => b.value - a.value);
  }
}
