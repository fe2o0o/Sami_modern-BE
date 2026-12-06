import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { BranchScope } from '../../common/utils/branch-scope.util';
import { businessToday } from '../../common/utils/business-date.util';
import { FinancialCenterLedgerService } from '../financial-center/financial-center-ledger.service';
import { FinancialCenterQueryDto } from '../financial-center/dto/financial-center-query.dto';
import { Grouping, autoGrouping, groupKey, groupKeys } from '../sales-dashboard/sales-dashboard-math';
import { InventoryDashboardQueryDto, MovementEvent } from './dto/inventory-dashboard-query.dto';
import { InventoryDashboardService, Position, Row } from './inventory-dashboard.service';
import { EPS, QTY_EPS, abcClasses, compareValues, round2, round3, share } from './inventory-dashboard-math';
import {
  COGS_VALUE,
  EVENT_SQL,
  MOVEMENT_JOINS,
  SIGNED_QTY,
  TRANSFER_JOINS,
  flowSql,
  internalTransfer,
  num,
  scopeWhere,
} from './inventory-dashboard-sql';

const str = (v: unknown): string | null => (v == null || v === '' ? null : String(v));

/** Most rows a product list returns (the page shows the top ones; exports take them all). */
const PRODUCT_ROWS_MAX = 2000;

/**
 * Inventory dashboard, phase 2 — stock movements (by business event, in vs
 * out, top products, by warehouse, the movement log with running balances)
 * and valuation (by product with ABC classes, warehouse, category and type,
 * plus the general-ledger reconciliation). Movement figures are flows of the
 * scope: a transfer between two warehouses in scope and a made-to-order
 * reclass pair move stock inside it and are left out of company in / out.
 */
@Injectable()
export class InventoryAnalysisService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly ledger: FinancialCenterLedgerService,
    private readonly base: InventoryDashboardService,
  ) {}

  // =========================================================
  // MOVEMENTS — business events, in vs out, products, warehouses
  // =========================================================
  async movements(q: InventoryDashboardQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    const today = businessToday();
    const end = w.to < today ? w.to : today;
    const grouping: Grouping = q.grouping ?? autoGrouping(w.from, w.to);
    const f = await this.base.filter(q);
    const s = scopeWhere(f, scope);
    const it = internalTransfer(f, scope);
    const query = (from: string, to: string) =>
      this.dataSource.query(
        `SELECT DATE_FORMAT(m.movement_date, '%Y-%m-%d') d, ${EVENT_SQL} ev, m.direction dir, m.product_id pid, m.warehouse_id wid,
                p.unit_id unitId, (${flowSql(it)}) flow, COUNT(*) n, SUM(m.quantity) qty, SUM(m.quantity * m.unit_cost) value
           FROM stock_movements m ${MOVEMENT_JOINS} ${TRANSFER_JOINS}
          WHERE m.movement_date BETWEEN ? AND ?${s.sql}
          GROUP BY d, ev, dir, pid, wid, unitId, flow`,
        [...it.params, from, to, ...s.params],
      ) as Promise<Row[]>;
    const cmpEnd = w.compare ? (w.compare.to < today ? w.compare.to : today) : null;
    const [rows, cmpRows, units] = await Promise.all([
      end >= w.from ? query(w.from, end) : Promise.resolve([] as Row[]),
      w.compare && cmpEnd && cmpEnd >= w.compare.from ? query(w.compare.from, cmpEnd) : Promise.resolve(null),
      this.base.units(),
    ]);

    const totals = (rs: Row[]) => {
      let inValue = 0;
      let outValue = 0;
      let count = 0;
      let internal = 0;
      for (const r of rs) {
        const v = num(r.value);
        count += num(r.n);
        if (!num(r.flow)) {
          if (r.dir === 'in') count -= num(r.n); // a pair inside the scope counts once
          if (r.dir === 'out') internal += v;
          continue;
        }
        if (r.dir === 'in') inValue += v;
        else outValue += v;
      }
      return { inValue: round2(inValue), outValue: round2(outValue), net: round2(inValue - outValue), count, internal: round2(internal) };
    };
    const cur = totals(rows);
    const prev = cmpRows ? totals(cmpRows) : null;

    // By business event (every movement, flows and internal moves alike).
    const events = new Map<string, { event: string; direction: string; count: number; value: number; internalValue: number; units: Map<string, number> }>();
    for (const r of rows) {
      const k = `${r.ev}|${r.dir}`;
      const e = events.get(k) ?? { event: String(r.ev), direction: String(r.dir), count: 0, value: 0, internalValue: 0, units: new Map<string, number>() };
      e.count += num(r.n);
      e.value += num(r.value);
      if (!num(r.flow)) e.internalValue += num(r.value);
      const u = str(r.unitId) ?? '';
      e.units.set(u, (e.units.get(u) ?? 0) + num(r.qty));
      events.set(k, e);
    }
    const unitOf = (id: string) => this.base.unitOut(units.get(id) ?? { id: id || null, name: null, nameEn: null });

    // In vs out per bucket (flows only).
    const keys = end >= w.from ? groupKeys(w.from, w.to, grouping) : [];
    const trend = new Map(keys.map((k) => [k, { in: 0, out: 0 }]));
    for (const r of rows) {
      if (!num(r.flow)) continue;
      const b = trend.get(groupKey(String(r.d), grouping));
      if (!b) continue;
      if (r.dir === 'in') b.in += num(r.value);
      else b.out += num(r.value);
    }

    // Products and warehouses.
    const products = new Map<string, { inQty: number; outQty: number; inValue: number; outValue: number; count: number }>();
    const warehouses = new Map<string, { inValue: number; outValue: number; transferIn: number; transferOut: number; count: number }>();
    for (const r of rows) {
      const v = num(r.value);
      const isIn = r.dir === 'in';
      if (num(r.flow)) {
        const p = products.get(String(r.pid)) ?? { inQty: 0, outQty: 0, inValue: 0, outValue: 0, count: 0 };
        p.count += num(r.n);
        if (isIn) {
          p.inQty += num(r.qty);
          p.inValue += v;
        } else {
          p.outQty += num(r.qty);
          p.outValue += v;
        }
        products.set(String(r.pid), p);
      }
      // A warehouse sees every movement of its own, transfers included.
      const wh = warehouses.get(String(r.wid)) ?? { inValue: 0, outValue: 0, transferIn: 0, transferOut: 0, count: 0 };
      wh.count += num(r.n);
      if (isIn) wh.inValue += v;
      else wh.outValue += v;
      if (r.ev === 'transfer_in') wh.transferIn += v;
      if (r.ev === 'transfer_out') wh.transferOut += v;
      warehouses.set(String(r.wid), wh);
    }
    const top = [...products.entries()].sort((a, b) => b[1].inValue + b[1].outValue - (a[1].inValue + a[1].outValue)).slice(0, 10);
    const [names, whNames] = await Promise.all([this.productNames(top.map(([id]) => id)), this.warehouseNames([...warehouses.keys()])]);

    return {
      period: { from: w.from, to: w.to },
      compare: w.compare,
      grouping,
      asOf: end,
      kpis: {
        inValue: compareValues(cur.inValue, prev?.inValue ?? null),
        outValue: compareValues(cur.outValue, prev?.outValue ?? null),
        netValue: compareValues(cur.net, prev?.net ?? null),
        movements: compareValues(cur.count, prev?.count ?? null),
        internalTransfers: cur.internal,
      },
      events: [...events.values()]
        .map((e) => ({
          event: e.event,
          direction: e.direction,
          count: e.count,
          value: round2(e.value),
          internalValue: round2(e.internalValue),
          quantities: [...e.units.entries()].map(([u, qty]) => ({ ...unitOf(u), quantity: round3(qty) })).filter((x) => Math.abs(x.quantity) > QTY_EPS),
        }))
        .sort((a, b) => b.value - a.value),
      trend: keys.map((k) => {
        const b = trend.get(k)!;
        return { bucket: k, in: round2(b.in), out: round2(b.out), net: round2(b.in - b.out) };
      }),
      topProducts: top.map(([id, p]) => {
        const n = names.get(id);
        return {
          productId: id,
          code: n?.code ?? null,
          name: n?.name ?? null,
          nameEn: n?.nameEn ?? null,
          ...unitOf(n?.unitId ?? ''),
          inQty: round3(p.inQty),
          outQty: round3(p.outQty),
          inValue: round2(p.inValue),
          outValue: round2(p.outValue),
          count: p.count,
        };
      }),
      byWarehouse: [...warehouses.entries()]
        .map(([id, x]) => ({
          warehouseId: id,
          name: whNames.get(id)?.name ?? null,
          branch: whNames.get(id)?.branch ?? null,
          inValue: round2(x.inValue),
          outValue: round2(x.outValue),
          net: round2(x.inValue - x.outValue),
          transferIn: round2(x.transferIn),
          transferOut: round2(x.transferOut),
          count: x.count,
        }))
        .sort((a, b) => b.inValue + b.outValue - (a.inValue + a.outValue)),
    };
  }

  // =========================================================
  // MOVEMENT LOG — one row per movement, with the running balance
  // =========================================================
  async movementLog(q: InventoryDashboardQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    const f = await this.base.filter(q);
    const s = scopeWhere(f, scope);
    const page = q.page ?? 1;
    const perPage = q.perPage ?? 25;
    const outer: string[] = ['t.d BETWEEN ? AND ?'];
    const outerParams: unknown[] = [w.from, w.to];
    if (q.event) {
      outer.push('t.event = ?');
      outerParams.push(q.event);
    }
    if (q.search?.trim()) {
      const like = `%${q.search.trim()}%`;
      outer.push('(t.code LIKE ? OR t.name LIKE ? OR t.nameEn LIKE ? OR t.sourceNumber LIKE ?)');
      outerParams.push(like, like, like, like);
    }
    // The running balance is taken over each product × warehouse's whole history
    // (the scope filters keep or drop whole pairs, never single movements).
    const inner = `
      SELECT m.id, DATE_FORMAT(m.movement_date, '%Y-%m-%d') d, m.created_at createdAt, m.product_id productId, m.warehouse_id warehouseId,
             m.direction, m.quantity, m.unit_cost unitCost, m.source_type sourceType, m.source_id sourceId, m.source_number sourceNumber,
             m.notes, m.made_to_order madeToOrder, ${EVENT_SQL} event, p.code, p.name, p.name_en nameEn, p.unit_id unitId, w.name warehouse
        FROM stock_movements m ${MOVEMENT_JOINS}
       WHERE 1 = 1${s.sql}`;
    const where = outer.join(' AND ');
    const dir = q.sortOrder === 'asc' ? 'ASC' : 'DESC';
    const [rows, totals, units] = await Promise.all([
      this.dataSource.query(
        `SELECT * FROM (${inner}) t WHERE ${where} ORDER BY t.d ${dir}, t.createdAt ${dir}, t.id ${dir} LIMIT ? OFFSET ?`,
        [...s.params, ...outerParams, perPage, (page - 1) * perPage],
      ) as Promise<Row[]>,
      this.dataSource.query(
        `SELECT COUNT(*) n, COALESCE(SUM(CASE WHEN t.direction = 'in' THEN t.quantity * t.unitCost ELSE 0 END), 0) inValue,
                COALESCE(SUM(CASE WHEN t.direction = 'out' THEN t.quantity * t.unitCost ELSE 0 END), 0) outValue
           FROM (${inner}) t WHERE ${where}`,
        [...s.params, ...outerParams],
      ) as Promise<Row[]>,
      this.base.units(),
    ]);
    // Running balance of the page's rows: every earlier movement of the same product
    // in the same warehouse (date, then entry time, then id). Plain joins, no window
    // functions — production runs MySQL, which may predate them.
    const balances = rows.length
      ? new Map(
          (
            (await this.dataSource.query(
              `SELECT r.id, SUM(${SIGNED_QTY}) balance
                 FROM stock_movements r
                 JOIN stock_movements m ON m.product_id = r.product_id AND m.warehouse_id = r.warehouse_id
                  AND (m.movement_date < r.movement_date
                       OR (m.movement_date = r.movement_date AND (m.created_at < r.created_at OR (m.created_at = r.created_at AND m.id <= r.id))))
                WHERE r.id IN (?)
                GROUP BY r.id`,
              [rows.map((r) => r.id)],
            )) as Row[]
          ).map((b) => [String(b.id), num(b.balance)]),
        )
      : new Map<string, number>();
    return {
      rows: rows.map((r) => {
        const qty = round3(num(r.quantity));
        const cost = num(r.unitCost);
        return {
          id: String(r.id),
          date: String(r.d),
          productId: String(r.productId),
          code: str(r.code),
          name: str(r.name),
          nameEn: str(r.nameEn),
          ...this.base.unitOut(units.get(str(r.unitId) ?? '') ?? { id: str(r.unitId), name: null, nameEn: null }),
          warehouseId: String(r.warehouseId),
          warehouse: str(r.warehouse),
          event: String(r.event) as MovementEvent,
          direction: String(r.direction) as 'in' | 'out',
          quantity: qty,
          unitCost: round2(cost),
          value: round2(qty * cost),
          balance: round3(balances.get(String(r.id)) ?? 0),
          sourceType: str(r.sourceType),
          sourceId: str(r.sourceId),
          sourceNumber: str(r.sourceNumber),
          madeToOrder: num(r.madeToOrder) === 1,
          notes: str(r.notes),
        };
      }),
      total: num(totals[0]?.n),
      page,
      perPage,
      summary: { inValue: round2(num(totals[0]?.inValue)), outValue: round2(num(totals[0]?.outValue)) },
    };
  }

  // =========================================================
  // VALUATION — by product (ABC), warehouse, category, type
  // =========================================================
  async valuation(q: InventoryDashboardQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    const today = businessToday();
    const asOf = w.to < today ? w.to : today;
    const cmpAsOf = w.compare ? (w.compare.to < today ? w.compare.to : today) : null;
    const f = await this.base.filter(q);
    const [pos, cmpPos, units] = await Promise.all([
      this.base.positions(asOf, f, scope),
      cmpAsOf ? this.base.positions(cmpAsOf, f, scope) : Promise.resolve(null),
      this.base.units(),
    ]);
    const total = round2(pos.reduce((s, p) => s + p.value, 0));
    const cmpTotal = cmpPos ? round2(cmpPos.reduce((s, p) => s + p.value, 0)) : null;

    const perProduct = (ps: Position[]) => {
      const m = new Map<string, { qty: number; value: number; warehouses: number }>();
      for (const p of ps) {
        const e = m.get(p.productId) ?? { qty: 0, value: 0, warehouses: 0 };
        e.qty += p.qty;
        e.value += p.value;
        if (Math.abs(p.qty) > QTY_EPS) e.warehouses++;
        m.set(p.productId, e);
      }
      return m;
    };
    const cur = perProduct(pos);
    const prev = cmpPos ? perProduct(cmpPos) : null;
    const abc = abcClasses([...cur.entries()].map(([id, e]) => ({ id, value: e.value })));
    const ids = [...cur.keys()];
    const names = await this.productNames(ids);
    const products = ids
      .map((id) => {
        const e = cur.get(id)!;
        const n = names.get(id);
        const a = abc.get(id)!;
        return {
          productId: id,
          code: n?.code ?? null,
          name: n?.name ?? null,
          nameEn: n?.nameEn ?? null,
          type: n?.type ?? null,
          category: n?.category ?? null,
          categoryEn: n?.categoryEn ?? null,
          ...this.base.unitOut(units.get(n?.unitId ?? '') ?? { id: n?.unitId ?? null, name: null, nameEn: null }),
          quantity: round3(e.qty),
          value: round2(e.value),
          averageCost: Math.abs(e.qty) > QTY_EPS ? round2(e.value / e.qty) : null,
          previous: prev ? round2(prev.get(id)?.value ?? 0) : null,
          share: share(e.value, total),
          cumulativeShare: a.cumulative,
          abc: a.cls,
          warehouses: e.warehouses,
        };
      })
      .sort((a, b) => b.value - a.value);

    const abcSummary = (['A', 'B', 'C'] as const).map((cls) => {
      const list = products.filter((p) => p.abc === cls);
      const value = round2(list.reduce((s, p) => s + p.value, 0));
      return { cls, count: list.length, value, share: share(value, total) };
    });
    const withPrevious = <T extends { value: number }>(rows: T[], prevRows: T[] | null, key: (r: T) => string) => {
      const pm = new Map((prevRows ?? []).map((r) => [key(r), r.value]));
      return rows.map((r) => ({ ...r, previous: prevRows ? round2(pm.get(key(r)) ?? 0) : null }));
    };
    const g = (ps: Position[], t: number) => ({
      wh: this.base.group(ps, (p) => p.warehouseId, (p) => ({ id: p.warehouseId, name: p.warehouse, branch: p.branch }), t),
      cat: this.base.group(ps, (p) => p.categoryId ?? '', (p) => ({ id: p.categoryId, name: p.category, nameEn: p.categoryEn }), t),
      type: this.base.group(ps, (p) => p.type, (p) => ({ type: p.type }), t),
    });
    const curG = g(pos, total);
    const prevG = cmpPos ? g(cmpPos, cmpTotal ?? 0) : null;

    return {
      period: { from: w.from, to: w.to },
      compare: w.compare,
      asOf,
      compareAsOf: cmpAsOf,
      costingMethod: 'weighted_average' as const,
      summary: {
        value: compareValues(total, cmpTotal),
        products: products.filter((p) => Math.abs(p.quantity) > QTY_EPS).length,
        negative: products.filter((p) => p.quantity < -QTY_EPS || p.value < -EPS).length,
        abc: abcSummary,
      },
      products: products.slice(0, PRODUCT_ROWS_MAX),
      totalProducts: products.length,
      byWarehouse: withPrevious(curG.wh, prevG?.wh ?? null, (r) => String(r.id)),
      byCategory: withPrevious(curG.cat, prevG?.cat ?? null, (r) => String(r.id ?? '')),
      byType: withPrevious(curG.type, prevG?.type ?? null, (r) => String(r.type)),
    };
  }

  /**
   * Decision 6 — stock value vs the general ledger (needs financial_center.view):
   * the inventory accounts' balance at the period end beside the stock ledger's
   * value, and the ledger's COGS beside the physical COGS of the period. Only the
   * branch filter applies (accounts are not kept per warehouse or category).
   */
  async reconciliation(q: InventoryDashboardQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    const today = businessToday();
    const asOf = w.to < today ? w.to : today;
    const end = asOf;
    const branchOnly = { branchId: q.branchId, categoryIds: null };
    const fq = Object.assign(new FinancialCenterQueryDto(), { dateFrom: w.from, dateTo: asOf, compare: 'none', branchId: q.branchId });
    const s = scopeWhere(branchOnly, scope);
    const [pos, position, expenses, cogsRow] = await Promise.all([
      this.base.positions(asOf, branchOnly, scope),
      this.ledger.position(fq, scope),
      this.ledger.expenses(fq, scope),
      end >= w.from
        ? (this.dataSource.query(
            `SELECT COALESCE(SUM(${COGS_VALUE}), 0) cogs FROM stock_movements m JOIN warehouses w ON w.id = m.warehouse_id JOIN products p ON p.id = m.product_id
              WHERE m.movement_date BETWEEN ? AND ?${s.sql}`,
            [w.from, end, ...s.params],
          ) as Promise<Row[]>)
        : Promise.resolve([{ cogs: 0 }] as Row[]),
    ]);
    const stockValue = round2(pos.reduce((t, p) => t + p.value, 0));
    const accounts = position.lines.filter((l) => l.cls === 'inventory').map((l) => ({ accountId: l.accountId, code: l.code, name: l.name, nameEn: l.nameEn, amount: l.amount }));
    const glInventory = round2(accounts.reduce((t, a) => t + a.amount, 0));
    const physicalCogs = round2(num(cogsRow[0]?.cogs));
    const glCogs = round2(expenses.totals.cogs);
    return {
      asOf,
      period: { from: w.from, to: asOf },
      scopeIgnored: !!(q.warehouseId || q.categoryId || q.productId || q.productType),
      stockValue,
      glInventory,
      difference: round2(glInventory - stockValue),
      accounts,
      physicalCogs,
      glCogs,
      cogsDifference: round2(glCogs - physicalCogs),
    };
  }

  // =========================================================
  // HELPERS
  // =========================================================
  async productNames(ids: string[]) {
    const out = new Map<string, { code: string | null; name: string | null; nameEn: string | null; unitId: string | null; type: string | null; category: string | null; categoryEn: string | null }>();
    if (!ids.length) return out;
    const rows = (await this.dataSource.query(
      `SELECT p.id, p.code, p.name, p.name_en nameEn, p.unit_id unitId, p.product_type type, c.name category, c.name_en categoryEn
         FROM products p LEFT JOIN product_categories c ON c.id = p.category_id WHERE p.id IN (?)`,
      [ids],
    )) as Row[];
    for (const r of rows) {
      out.set(String(r.id), { code: str(r.code), name: str(r.name), nameEn: str(r.nameEn), unitId: str(r.unitId), type: str(r.type), category: str(r.category), categoryEn: str(r.categoryEn) });
    }
    return out;
  }

  async warehouseNames(ids: string[]) {
    const out = new Map<string, { name: string | null; branchId: string | null; branch: string | null }>();
    if (!ids.length) return out;
    const rows = (await this.dataSource.query(
      `SELECT w.id, w.name, w.branch_id branchId, b.name branch FROM warehouses w LEFT JOIN branches b ON b.id = w.branch_id WHERE w.id IN (?)`,
      [ids],
    )) as Row[];
    for (const r of rows) out.set(String(r.id), { name: str(r.name), branchId: str(r.branchId), branch: str(r.branch) });
    return out;
  }
}
