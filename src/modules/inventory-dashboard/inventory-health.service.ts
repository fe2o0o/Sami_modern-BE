import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { BranchScope } from '../../common/utils/branch-scope.util';
import { businessToday } from '../../common/utils/business-date.util';
import { FinancialCenterLedgerService } from '../financial-center/financial-center-ledger.service';
import { InventoryDashboardQueryDto, LowStockBasis, StockStatus } from './dto/inventory-dashboard-query.dto';
import { InventoryDashboardService, Row } from './inventory-dashboard.service';
import { InventoryAnalysisService } from './inventory-analysis.service';
import {
  AGING_BUCKETS,
  AgingBucket,
  DayDelta,
  EPS,
  QTY_EPS,
  USAGE_WINDOW_DAYS,
  agingBucket,
  averageInventory,
  coverageDays,
  daysBetween,
  movementClass,
  reorderSuggestion,
  round2,
  round3,
  share,
  shiftIso,
  stockStatus,
  turnover,
} from './inventory-dashboard-math';
import {
  AGING_IN,
  AGING_OUT,
  COGS_VALUE,
  MOVEMENT_JOINS,
  SIGNED_VALUE,
  STOCK_PRODUCT,
  USAGE_QTY,
  num,
  productWhere,
  scopeWhere,
} from './inventory-dashboard-sql';

const str = (v: unknown): string | null => (v == null || v === '' ? null : String(v));
const NEEDS_STOCK: StockStatus[] = ['negative', 'out', 'critical', 'low'];
const ROWS_MAX = 2000;

interface Balance {
  pid: string;
  wid: string | null;
  q: number;
  r: number;
  value: number;
  avgCost: number;
  min: number;
  max: number;
  reorderPoint: number;
}

/**
 * Inventory dashboard, phases 3–4 — replenishment (low / out of stock and
 * reorder estimates), aging (buckets, slow and non-moving stock, overstock),
 * turnover by product / category / warehouse, and the warehouse comparison.
 * Statuses, reservations and thresholds are "now" (they have no history);
 * turnover and flows follow the period.
 */
@Injectable()
export class InventoryHealthService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly ledger: FinancialCenterLedgerService,
    private readonly base: InventoryDashboardService,
    private readonly analysis: InventoryAnalysisService,
  ) {}

  // =========================================================
  // REPLENISHMENT — what needs stock, and how much (estimate)
  // =========================================================
  async replenishment(q: InventoryDashboardQueryDto, scope: BranchScope) {
    const today = businessToday();
    const basis: LowStockBasis = q.lowStockBasis ?? 'warehouse';
    const f = await this.base.filter(q);
    const [balances, products, usage, lastBuy, units] = await Promise.all([
      this.balances(q, scope),
      this.thresholdProducts(q),
      this.usage(q, scope, today, basis),
      this.lastPurchases(q, scope),
      this.base.units(),
    ]);
    const rows = basis === 'company' ? this.byProduct(balances) : balances;
    const seen = new Set(rows.map((b) => b.pid));
    // Expected to be stocked (a minimum or reorder point) but no balance anywhere in scope.
    for (const p of products.values()) {
      if (seen.has(p.id) || !p.active || (p.min <= 0 && p.reorderPoint <= 0)) continue;
      if (f.warehouseId) continue; // one warehouse: only its own rows
      rows.push({ pid: p.id, wid: null, q: 0, r: 0, value: 0, avgCost: 0, min: p.min, max: p.max, reorderPoint: p.reorderPoint });
    }
    const [names, whNames] = await Promise.all([
      this.analysis.productNames([...new Set(rows.map((b) => b.pid))]),
      this.analysis.warehouseNames([...new Set(rows.map((b) => b.wid).filter((x): x is string => !!x))]),
    ]);

    const counts: Record<string, number> = { negative: 0, out: 0, critical: 0, low: 0 };
    let suggestedValue = 0;
    const list = rows
      .map((b) => {
        const status = stockStatus(b.q, b.r, { min: b.min, max: b.max, reorderPoint: b.reorderPoint });
        if (!NEEDS_STOCK.includes(status)) return null;
        const p = products.get(b.pid);
        if (p && !p.active) return null;
        counts[status]++;
        const used = usage.get(basis === 'company' ? b.pid : `${b.pid}|${b.wid}`) ?? 0;
        const daily = used > 0 ? used / USAGE_WINDOW_DAYS : 0;
        const available = b.q - Math.max(0, b.r);
        const suggestion = reorderSuggestion({ available, min: b.min, reorderPoint: b.reorderPoint, max: b.max, dailyUsage: daily });
        const n = names.get(b.pid);
        const buy = lastBuy.get(b.pid);
        const unitCost = b.avgCost > 0 ? b.avgCost : (buy?.unitCost ?? 0);
        const value = suggestion ? round2(suggestion.quantity * unitCost) : null;
        if (value) suggestedValue += value;
        return {
          productId: b.pid,
          code: n?.code ?? null,
          name: n?.name ?? null,
          nameEn: n?.nameEn ?? null,
          type: n?.type ?? null,
          ...this.base.unitOut(units.get(n?.unitId ?? '') ?? { id: n?.unitId ?? null, name: null, nameEn: null }),
          warehouseId: b.wid,
          warehouse: b.wid ? (whNames.get(b.wid)?.name ?? null) : null,
          onHand: round3(b.q),
          reserved: round3(b.r),
          available: round3(available),
          minQuantity: round3(b.min),
          reorderPoint: round3(b.reorderPoint),
          maxQuantity: round3(b.max),
          dailyUsage: round3(daily),
          coverageDays: coverageDays(available, daily),
          suggestedQuantity: suggestion?.quantity ?? null,
          suggestionBasis: suggestion?.basis ?? null,
          unitCost: unitCost > 0 ? round2(unitCost) : null,
          suggestedValue: value,
          lastSupplier: buy?.supplier ?? null,
          lastPurchaseDate: buy?.date ?? null,
          status,
        };
      })
      .filter((x): x is NonNullable<typeof x> => !!x)
      .sort((a, b) => NEEDS_STOCK.indexOf(a.status) - NEEDS_STOCK.indexOf(b.status) || (a.coverageDays ?? -1) - (b.coverageDays ?? -1));

    return {
      basis,
      usageWindowDays: USAGE_WINDOW_DAYS,
      summary: {
        ...counts,
        total: list.length,
        withSuggestion: list.filter((r) => r.suggestedQuantity != null).length,
        suggestedValue: round2(suggestedValue),
        thresholdsSet: [...products.values()].filter((p) => p.min > 0 || p.max > 0 || p.reorderPoint > 0).length,
      },
      rows: list.slice(0, ROWS_MAX),
      totalRows: list.length,
    };
  }

  // =========================================================
  // AGING — buckets, slow / non-moving, overstock
  // =========================================================
  async aging(q: InventoryDashboardQueryDto, scope: BranchScope) {
    const today = businessToday();
    const basis: LowStockBasis = q.lowStockBasis ?? 'warehouse';
    const f = await this.base.filter(q);
    const s = scopeWhere(f, scope);
    const [balances, clocks, usage, units] = await Promise.all([
      this.balances(q, scope),
      this.dataSource.query(
        `SELECT m.product_id pid,
                DATE_FORMAT(MAX(CASE WHEN ${AGING_OUT} THEN m.movement_date END), '%Y-%m-%d') lastOut,
                DATE_FORMAT(MAX(CASE WHEN ${AGING_IN} THEN m.movement_date END), '%Y-%m-%d') lastIn
           FROM stock_movements m ${MOVEMENT_JOINS}
          WHERE (${AGING_OUT} OR ${AGING_IN})${s.sql}
          GROUP BY m.product_id`,
        s.params,
      ) as Promise<Row[]>,
      this.usage(q, scope, today, 'company'),
      this.base.units(),
    ]);
    const clock = new Map(clocks.map((r) => [String(r.pid), { out: str(r.lastOut), in: str(r.lastIn) }]));
    const perProduct = this.byProduct(balances);
    const names = await this.analysis.productNames(perProduct.map((p) => p.pid));

    const buckets = new Map<AgingBucket, { count: number; value: number }>(AGING_BUCKETS.map((b) => [b, { count: 0, value: 0 }]));
    const classes = { active: { count: 0, value: 0 }, slow: { count: 0, value: 0 }, non_moving: { count: 0, value: 0 } };
    let stockValue = 0;
    const rows = perProduct
      .filter((p) => p.q > QTY_EPS)
      .map((p) => {
        const c = clock.get(p.pid);
        const date = c?.out ?? c?.in ?? null;
        const days = date ? daysBetween(date, today) : null;
        const cls = movementClass(p.q, days);
        const bucket = agingBucket(days);
        const b = buckets.get(bucket)!;
        b.count++;
        b.value += p.value;
        stockValue += p.value;
        if (cls === 'active' || cls === 'slow' || cls === 'non_moving') {
          classes[cls].count++;
          classes[cls].value += p.value;
        }
        const daily = (usage.get(p.pid) ?? 0) / USAGE_WINDOW_DAYS;
        const n = names.get(p.pid);
        return {
          productId: p.pid,
          code: n?.code ?? null,
          name: n?.name ?? null,
          nameEn: n?.nameEn ?? null,
          type: n?.type ?? null,
          category: n?.category ?? null,
          categoryEn: n?.categoryEn ?? null,
          ...this.base.unitOut(units.get(n?.unitId ?? '') ?? { id: n?.unitId ?? null, name: null, nameEn: null }),
          quantity: round3(p.q),
          value: round2(p.value),
          clockDate: date,
          clockBasis: c?.out ? ('out' as const) : c?.in ? ('in' as const) : null,
          days,
          bucket,
          movement: cls,
          coverageDays: coverageDays(p.q, daily),
        };
      })
      .sort((a, b) => (b.days ?? 1e9) - (a.days ?? 1e9) || b.value - a.value);

    // Overstock: above the maximum, per warehouse (default) or on the company total.
    const overRows = basis === 'company' ? perProduct : balances;
    const over = overRows.filter((b) => b.max > QTY_EPS && b.q > b.max + QTY_EPS);
    const [overNames, whNames] = await Promise.all([
      this.analysis.productNames(over.map((b) => b.pid).filter((id) => !names.has(id))),
      this.analysis.warehouseNames([...new Set(over.map((b) => b.wid).filter((x): x is string => !!x))]),
    ]);
    const overstock = over
      .map((b) => {
        const n = names.get(b.pid) ?? overNames.get(b.pid);
        const excess = b.q - b.max;
        return {
          productId: b.pid,
          code: n?.code ?? null,
          name: n?.name ?? null,
          nameEn: n?.nameEn ?? null,
          ...this.base.unitOut(units.get(n?.unitId ?? '') ?? { id: n?.unitId ?? null, name: null, nameEn: null }),
          warehouseId: b.wid,
          warehouse: b.wid ? (whNames.get(b.wid)?.name ?? null) : null,
          onHand: round3(b.q),
          maxQuantity: round3(b.max),
          excessQuantity: round3(excess),
          excessValue: round2(excess * b.avgCost),
        };
      })
      .sort((a, b) => b.excessValue - a.excessValue);

    return {
      today,
      basis,
      thresholds: { slowDays: 90, nonMovingDays: 180 },
      summary: {
        stockValue: round2(stockValue),
        slow: { count: classes.slow.count, value: round2(classes.slow.value), share: share(classes.slow.value, stockValue) },
        nonMoving: { count: classes.non_moving.count, value: round2(classes.non_moving.value), share: share(classes.non_moving.value, stockValue) },
        active: { count: classes.active.count, value: round2(classes.active.value) },
        overstock: { count: overstock.length, value: round2(overstock.reduce((t, o) => t + o.excessValue, 0)) },
      },
      buckets: AGING_BUCKETS.map((k) => {
        const b = buckets.get(k)!;
        return { bucket: k, count: b.count, value: round2(b.value), share: share(b.value, stockValue) };
      }),
      rows: rows.slice(0, ROWS_MAX),
      totalRows: rows.length,
      overstock: overstock.slice(0, ROWS_MAX),
    };
  }

  // =========================================================
  // TURNOVER — COGS ÷ average inventory, DIO, by product / category / warehouse
  // =========================================================
  async turnover(q: InventoryDashboardQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    const today = businessToday();
    const end = w.to < today ? w.to : today;
    const f = await this.base.filter(q);
    const s = scopeWhere(f, scope);
    const empty = end < w.from;
    const days = empty ? 0 : daysBetween(w.from, end) + 1;
    const [series, cogsRows, units] = await Promise.all([
      empty
        ? Promise.resolve([] as Row[])
        : (this.dataSource.query(
            `SELECT m.product_id pid, m.warehouse_id wid, CASE WHEN m.movement_date < ? THEN '' ELSE DATE_FORMAT(m.movement_date, '%Y-%m-%d') END d,
                    SUM(${SIGNED_VALUE}) v
               FROM stock_movements m JOIN warehouses w ON w.id = m.warehouse_id JOIN products p ON p.id = m.product_id
              WHERE m.movement_date <= ?${s.sql}
              GROUP BY pid, wid, d`,
            [w.from, end, ...s.params],
          ) as Promise<Row[]>),
      empty
        ? Promise.resolve([] as Row[])
        : (this.dataSource.query(
            `SELECT m.product_id pid, m.warehouse_id wid, SUM(${COGS_VALUE}) cogs
               FROM stock_movements m JOIN warehouses w ON w.id = m.warehouse_id JOIN products p ON p.id = m.product_id
              WHERE m.movement_date BETWEEN ? AND ?${s.sql}
              GROUP BY pid, wid`,
            [w.from, end, ...s.params],
          ) as Promise<Row[]>),
      this.base.units(),
    ]);

    // Per product × warehouse: opening value, daily deltas and COGS.
    const cells = new Map<string, { pid: string; wid: string; opening: number; deltas: DayDelta[]; cogs: number }>();
    const cell = (pid: string, wid: string) => {
      const k = `${pid}|${wid}`;
      const c = cells.get(k) ?? { pid, wid, opening: 0, deltas: [], cogs: 0 };
      cells.set(k, c);
      return c;
    };
    for (const r of series) {
      const c = cell(String(r.pid), String(r.wid));
      if (r.d === '') c.opening += num(r.v);
      else c.deltas.push({ d: String(r.d), v: num(r.v) });
    }
    for (const r of cogsRows) cell(String(r.pid), String(r.wid)).cogs += num(r.cogs);

    // Average inventory is linear in the deltas, so a group's average = Σ of its cells' averages.
    type Acc = { cogs: number; average: number; closing: number };
    const acc = (m: Map<string, Acc>, k: string, a: Acc) => {
      const e = m.get(k) ?? { cogs: 0, average: 0, closing: 0 };
      e.cogs += a.cogs;
      e.average += a.average;
      e.closing += a.closing;
      m.set(k, e);
    };
    const byProduct = new Map<string, Acc>();
    const byWarehouse = new Map<string, Acc>();
    const company: Acc = { cogs: 0, average: 0, closing: 0 };
    for (const c of cells.values()) {
      const a = {
        cogs: c.cogs,
        average: empty ? 0 : averageInventory(c.opening, c.deltas, w.from, end).average,
        closing: c.opening + c.deltas.reduce((t, d) => t + d.v, 0),
      };
      acc(byProduct, c.pid, a);
      acc(byWarehouse, c.wid, a);
      company.cogs += a.cogs;
      company.average += a.average;
      company.closing += a.closing;
    }
    const [names, whNames] = await Promise.all([this.analysis.productNames([...byProduct.keys()]), this.analysis.warehouseNames([...byWarehouse.keys()])]);
    const byCategory = new Map<string, Acc & { name: string | null; nameEn: string | null }>();
    for (const [pid, a] of byProduct) {
      const n = names.get(pid);
      const k = n?.category ?? '';
      const e = byCategory.get(k) ?? { cogs: 0, average: 0, closing: 0, name: n?.category ?? null, nameEn: n?.categoryEn ?? null };
      e.cogs += a.cogs;
      e.average += a.average;
      e.closing += a.closing;
      byCategory.set(k, e);
    }
    const figures = (a: Acc) => {
      const t = turnover(a.cogs, a.average, days);
      const dailyCogs = days > 0 ? a.cogs / days : 0;
      return {
        cogs: round2(a.cogs),
        averageInventory: round2(a.average),
        closingValue: round2(a.closing),
        turnover: t.turnover,
        dio: t.dio,
        // Days the closing stock lasts at the period's COGS rate (value based: works across units).
        coverageDays: dailyCogs > EPS && a.closing > EPS ? Math.round(a.closing / dailyCogs) : null,
      };
    };
    const products = [...byProduct.entries()]
      .filter(([, a]) => Math.abs(a.average) >= EPS || Math.abs(a.cogs) >= EPS || Math.abs(a.closing) >= EPS)
      .map(([pid, a]) => {
        const n = names.get(pid);
        return {
          productId: pid,
          code: n?.code ?? null,
          name: n?.name ?? null,
          nameEn: n?.nameEn ?? null,
          type: n?.type ?? null,
          category: n?.category ?? null,
          categoryEn: n?.categoryEn ?? null,
          ...this.base.unitOut(units.get(n?.unitId ?? '') ?? { id: n?.unitId ?? null, name: null, nameEn: null }),
          ...figures(a),
        };
      })
      .sort((a, b) => b.cogs - a.cogs || b.averageInventory - a.averageInventory);

    return {
      period: { from: w.from, to: w.to },
      asOf: end,
      days,
      basis: 'physical' as const,
      company: figures(company),
      products: products.slice(0, ROWS_MAX),
      totalProducts: products.length,
      byCategory: [...byCategory.values()]
        .filter((c) => Math.abs(c.average) >= EPS || Math.abs(c.cogs) >= EPS)
        .map((c) => ({ name: c.name, nameEn: c.nameEn, ...figures(c) }))
        .sort((a, b) => b.cogs - a.cogs),
      byWarehouse: [...byWarehouse.entries()]
        .filter(([, a]) => Math.abs(a.average) >= EPS || Math.abs(a.cogs) >= EPS)
        .map(([wid, a]) => ({ warehouseId: wid, name: whNames.get(wid)?.name ?? null, branch: whNames.get(wid)?.branch ?? null, ...figures(a) }))
        .sort((a, b) => b.cogs - a.cogs),
    };
  }

  // =========================================================
  // WAREHOUSES — comparison and health
  // =========================================================
  async warehouses(q: InventoryDashboardQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    const today = businessToday();
    const end = w.to < today ? w.to : today;
    const asOf = end;
    const f = await this.base.filter(q);
    const s = scopeWhere(f, scope);
    const [pos, live, flows, turn, last] = await Promise.all([
      this.base.positions(asOf, f, scope),
      this.balances(q, scope),
      end >= w.from
        ? (this.dataSource.query(
            `SELECT m.warehouse_id wid, m.movement_type t, m.direction dir, COUNT(*) n, SUM(m.quantity * m.unit_cost) v
               FROM stock_movements m JOIN warehouses w ON w.id = m.warehouse_id JOIN products p ON p.id = m.product_id
              WHERE m.movement_date BETWEEN ? AND ?${s.sql}
              GROUP BY wid, t, dir`,
            [w.from, end, ...s.params],
          ) as Promise<Row[]>)
        : Promise.resolve([] as Row[]),
      this.turnover(q, scope),
      this.dataSource.query(
        `SELECT m.warehouse_id wid, DATE_FORMAT(MAX(m.movement_date), '%Y-%m-%d') d
           FROM stock_movements m JOIN warehouses w ON w.id = m.warehouse_id JOIN products p ON p.id = m.product_id
          WHERE 1 = 1${s.sql} GROUP BY wid`,
        s.params,
      ) as Promise<Row[]>,
    ]);
    const total = pos.reduce((t, p) => t + p.value, 0);
    type Wh = {
      value: number;
      products: Set<string>;
      reservedValue: number;
      statuses: Record<StockStatus, number>;
      inValue: number;
      outValue: number;
      transferIn: number;
      transferOut: number;
      adjustments: number;
      movements: number;
    };
    const m = new Map<string, Wh>();
    const get = (id: string) => {
      const e = m.get(id) ?? {
        value: 0,
        products: new Set<string>(),
        reservedValue: 0,
        statuses: { negative: 0, out: 0, critical: 0, low: 0, over: 0, ok: 0 },
        inValue: 0,
        outValue: 0,
        transferIn: 0,
        transferOut: 0,
        adjustments: 0,
        movements: 0,
      };
      m.set(id, e);
      return e;
    };
    for (const p of pos) {
      const e = get(p.warehouseId);
      e.value += p.value;
      if (p.qty > QTY_EPS) e.products.add(p.productId);
    }
    for (const b of live) {
      if (!b.wid) continue;
      const e = get(b.wid);
      e.reservedValue += Math.max(0, b.r) * b.avgCost;
      e.statuses[stockStatus(b.q, b.r, { min: b.min, max: b.max, reorderPoint: b.reorderPoint })]++;
    }
    for (const r of flows) {
      const e = get(String(r.wid));
      const v = num(r.v);
      e.movements += num(r.n);
      if (r.dir === 'in') e.inValue += v;
      else e.outValue += v;
      if (r.t === 'transfer') {
        if (r.dir === 'in') e.transferIn += v;
        else e.transferOut += v;
      }
      if (r.t === 'adjustment') e.adjustments += r.dir === 'in' ? v : -v;
    }
    const turnBy = new Map(turn.byWarehouse.map((t) => [t.warehouseId, t]));
    const lastBy = new Map(last.map((r) => [String(r.wid), str(r.d)]));
    const names = await this.analysis.warehouseNames([...m.keys()]);
    const rows = [...m.entries()]
      .map(([id, e]) => {
        const t = turnBy.get(id);
        const issues = e.statuses.negative + e.statuses.out + e.statuses.critical;
        return {
          warehouseId: id,
          name: names.get(id)?.name ?? null,
          branchId: names.get(id)?.branchId ?? null,
          branch: names.get(id)?.branch ?? null,
          value: round2(e.value),
          share: share(e.value, total),
          products: e.products.size,
          reservedValue: round2(e.reservedValue),
          statuses: e.statuses,
          inValue: round2(e.inValue),
          outValue: round2(e.outValue),
          transferIn: round2(e.transferIn),
          transferOut: round2(e.transferOut),
          adjustments: round2(e.adjustments),
          movements: e.movements,
          cogs: t?.cogs ?? 0,
          averageInventory: t?.averageInventory ?? 0,
          turnover: t?.turnover ?? null,
          dio: t?.dio ?? null,
          lastMovement: lastBy.get(id) ?? null,
          // Health: anything negative or critical is bad; low / out is a warning.
          health: e.statuses.negative + e.statuses.critical > 0 ? 'bad' : issues + e.statuses.low > 0 ? 'warn' : 'ok',
        };
      })
      .sort((a, b) => b.value - a.value);
    return { period: { from: w.from, to: w.to }, asOf, totalValue: round2(total), rows };
  }

  // =========================================================
  // BUILDING BLOCKS
  // =========================================================
  /** Live balances in scope: one row per product × warehouse, with the product's thresholds. */
  private async balances(q: InventoryDashboardQueryDto, scope: BranchScope): Promise<Balance[]> {
    const f = await this.base.filter(q);
    const s = scopeWhere(f, scope);
    const rows = (await this.dataSource.query(
      `SELECT ws.product_id pid, ws.warehouse_id wid, ws.quantity q, ws.reserved_quantity r, ws.avg_cost c,
              ws.quantity * ws.avg_cost + ws.mto_value v, p.min_quantity mn, p.max_quantity mx, p.reorder_point rp
         FROM warehouse_stock ws JOIN warehouses w ON w.id = ws.warehouse_id JOIN products p ON p.id = ws.product_id
        WHERE ${STOCK_PRODUCT} AND p.deleted_at IS NULL${s.sql}`,
      s.params,
    )) as Row[];
    return rows.map((r) => ({
      pid: String(r.pid),
      wid: String(r.wid),
      q: num(r.q),
      r: num(r.r),
      value: num(r.v),
      avgCost: num(r.c),
      min: num(r.mn),
      max: num(r.mx),
      reorderPoint: num(r.rp),
    }));
  }

  /** Balances summed per product (company basis); the average cost is value-weighted. */
  private byProduct(balances: Balance[]): Balance[] {
    const m = new Map<string, Balance>();
    for (const b of balances) {
      const e = m.get(b.pid) ?? { ...b, wid: null, q: 0, r: 0, value: 0, avgCost: 0 };
      e.q += b.q;
      e.r += b.r;
      e.value += b.value;
      e.avgCost += b.q * b.avgCost; // Σ q × cost, divided below
      m.set(b.pid, e);
    }
    return [...m.values()].map((e) => ({ ...e, avgCost: Math.abs(e.q) > QTY_EPS ? e.avgCost / e.q : 0 }));
  }

  /** Stocked products (the master data) with their thresholds and active flag. */
  private async thresholdProducts(q: InventoryDashboardQueryDto) {
    const f = await this.base.filter(q);
    const params: unknown[] = [];
    const where = productWhere(f, 'p', params);
    const rows = (await this.dataSource.query(
      `SELECT p.id, p.is_active active, p.min_quantity mn, p.max_quantity mx, p.reorder_point rp
         FROM products p WHERE p.deleted_at IS NULL AND ${STOCK_PRODUCT}${where}`,
      params,
    )) as Row[];
    return new Map(rows.map((r) => [String(r.id), { id: String(r.id), active: num(r.active) === 1, min: num(r.mn), max: num(r.mx), reorderPoint: num(r.rp) }]));
  }

  /** Net quantity used (sales issues + production consumption) in the last USAGE_WINDOW_DAYS, per product (× warehouse). */
  private async usage(q: InventoryDashboardQueryDto, scope: BranchScope, today: string, basis: LowStockBasis): Promise<Map<string, number>> {
    const f = await this.base.filter(q);
    const s = scopeWhere(f, scope);
    const from = shiftIso(today, -(USAGE_WINDOW_DAYS - 1));
    const rows = (await this.dataSource.query(
      `SELECT m.product_id pid, m.warehouse_id wid, SUM(${USAGE_QTY}) used
         FROM stock_movements m ${MOVEMENT_JOINS}
        WHERE m.movement_date BETWEEN ? AND ?${s.sql}
        GROUP BY pid, wid`,
      [from, today, ...s.params],
    )) as Row[];
    const out = new Map<string, number>();
    for (const r of rows) {
      const k = basis === 'company' ? String(r.pid) : `${r.pid}|${r.wid}`;
      out.set(k, (out.get(k) ?? 0) + Math.max(0, num(r.used)));
    }
    return out;
  }

  /** Each product's last purchase receipt in scope: date, unit cost and supplier. */
  private async lastPurchases(q: InventoryDashboardQueryDto, scope: BranchScope) {
    const f = await this.base.filter(q);
    const s = scopeWhere(f, scope);
    const rows = (await this.dataSource.query(
      // Latest receipt per product without window functions (production runs MySQL):
      // the newest date, then the newest entry on that date.
      `SELECT m.product_id pid, DATE_FORMAT(m.movement_date, '%Y-%m-%d') d, m.created_at c, m.unit_cost unitCost, s2.name supplier
         FROM stock_movements m JOIN warehouses w ON w.id = m.warehouse_id JOIN products p ON p.id = m.product_id
         LEFT JOIN purchase_invoices pi ON pi.id = m.source_id
         LEFT JOIN suppliers s2 ON s2.id = pi.supplier_id
        WHERE m.movement_type = 'purchase' AND m.direction = 'in'${s.sql}
          AND m.movement_date = (SELECT MAX(x.movement_date) FROM stock_movements x
                                  WHERE x.product_id = m.product_id AND x.movement_type = 'purchase' AND x.direction = 'in' AND x.warehouse_id = m.warehouse_id)
        ORDER BY m.movement_date DESC, m.created_at DESC`,
      s.params,
    )) as Row[];
    // Rows come newest first: keep each product's first (one warehouse's latest may be older than another's).
    const out = new Map<string, { date: string | null; unitCost: number; supplier: string | null }>();
    for (const r of rows) if (!out.has(String(r.pid))) out.set(String(r.pid), { date: str(r.d), unitCost: num(r.unitCost), supplier: str(r.supplier) });
    return out;
  }
}
