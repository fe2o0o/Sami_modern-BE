import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { BranchScope } from '../../common/utils/branch-scope.util';
import { businessToday } from '../../common/utils/business-date.util';
import { FinancialCenterLedgerService } from '../financial-center/financial-center-ledger.service';
import { ManufacturingProductionService } from '../manufacturing/manufacturing-production.service';
import { Grouping, autoGrouping, groupKey, groupKeys } from '../sales-dashboard/sales-dashboard-math';
import { branchWhere, num } from '../sales-dashboard/sales-dashboard-sql';
import { statusSql } from '../inventory-dashboard/inventory-dashboard-sql';
import { ManufacturingDashboardQueryDto, OrderSort } from './dto/manufacturing-dashboard-query.dto';
import {
  CostBreakdown,
  UnitTotals,
  addCost,
  compareValues,
  costVariance,
  daysBetween,
  daysLate,
  emptyBreakdown,
  mean,
  onTime,
  rate,
  round2,
  round3,
  roundBreakdown,
} from './manufacturing-dashboard-math';

type Row = Record<string, unknown>;
interface SqlPart {
  sql: string;
  params: unknown[];
}
interface UnitName {
  id: string | null;
  name: string | null;
  nameEn: string | null;
}

const str = (v: unknown): string | null => (v == null ? null : String(v));
const OPEN = `('new','in_progress')`;
const PRODUCED = `('produced','done')`;
const DAY = (col: string) => `DATE_FORMAT(${col}, '%Y-%m-%d')`;

/** A production movement of an order's OWN product: in = output, out = its reversal. */
const PRODUCTION_FROM = `
  FROM stock_movements m
  JOIN manufacturing_orders mo ON m.source_type = 'manufacturing' AND mo.id = m.source_id AND mo.product_id = m.product_id
  JOIN products p ON p.id = mo.product_id
  WHERE m.movement_type = 'manufacturing'`;

/**
 * A component movement of an order: out = issued to production, in = given
 * back (a production reversal). Material released into stock that was never
 * issued from it (bought straight onto the order) is not a "return", so an in
 * counts only for a material the order actually drew from stock.
 */
const CONSUMPTION_FROM = `
  FROM stock_movements m
  JOIN manufacturing_orders mo ON m.source_type = 'manufacturing' AND mo.id = m.source_id AND mo.product_id <> m.product_id
  JOIN products p ON p.id = m.product_id
  WHERE m.movement_type = 'manufacturing'
    AND (m.direction = 'out' OR EXISTS (SELECT 1 FROM stock_movements x
         WHERE x.source_type = 'manufacturing' AND x.source_id = m.source_id AND x.product_id = m.product_id AND x.direction = 'out'))`;

const SIGNED_QTY = `(CASE WHEN m.direction = 'in' THEN m.quantity ELSE -m.quantity END)`;
const SIGNED_VALUE = `(CASE WHEN m.direction = 'in' THEN m.quantity * m.unit_cost ELSE -m.quantity * m.unit_cost END)`;

/** The order's first production date (the date stamped on its output movement). */
const PRODUCTION_DATE = `(SELECT ${DAY('MIN(pm.movement_date)')} FROM stock_movements pm
  WHERE pm.source_type = 'manufacturing' AND pm.source_id = mo.id AND pm.product_id = mo.product_id AND pm.direction = 'in' AND pm.movement_type = 'manufacturing')`;

/** Quantity handed to the customer from the order (its delivery-order lines). */
const DELIVERED = `(SELECT COALESCE(SUM(d.delivered_quantity), 0) FROM sales_delivery_items d WHERE d.manufacturing_order_id = mo.id AND d.deleted_at IS NULL)`;
/** Quantity the customer still waits for on the order's delivery lines. */
const OWED = `(SELECT COALESCE(SUM(GREATEST(d.ordered_quantity - d.delivered_quantity - d.cancelled_quantity, 0)), 0) FROM sales_delivery_items d WHERE d.manufacturing_order_id = mo.id AND d.deleted_at IS NULL)`;

const ORDER_SORT_SQL: Record<OrderSort, string> = {
  orderNumber: 'mo.order_number',
  orderDate: 'mo.order_date',
  productName: 'mo.product_name',
  customerName: 'mo.customer_name',
  quantity: 'mo.quantity',
  deliveryDate: 'mo.delivery_date',
  productionDate: 'productionDate',
  status: `FIELD(mo.status, 'new', 'in_progress', 'produced', 'done', 'cancelled')`,
  totalCost: 'mo.total_cost',
};

/**
 * Manufacturing dashboard — read-only aggregates over manufacturing orders
 * and the stock ledger. Rules (see the help texts on the page):
 *  - produced quantity / actual cost come from the production stock movements,
 *    dated with the production date; a production reversal posts the opposite
 *    movement and nets it out on its own date
 *  - order counts / planned quantity follow the order date (the period's orders)
 *  - backlog, delays and stock are "now"
 *  - quantities are never added across units of measure
 *  - the estimate is not stored, so there is no estimated-vs-actual variance
 *    for produced orders; open orders show today's estimate
 */
@Injectable()
export class ManufacturingDashboardService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly ledger: FinancialCenterLedgerService,
    private readonly production: ManufacturingProductionService,
  ) {}

  // =========================================================
  // OVERVIEW — KPIs, trend, statuses, efficiency, backlog, delays, lifecycle
  // =========================================================
  async overview(q: ManufacturingDashboardQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    const grouping: Grouping = q.grouping ?? autoGrouping(w.from, w.to);
    const today = businessToday();
    const s = this.orderScope(q, scope, 'm.warehouse_id');
    const o = this.orderScope(q, scope, 'mo.warehouse_id');

    const [prod, cmpProd, cohort, cmpCohort, open, closed, units, lifecycle] = await Promise.all([
      this.productionRows(w.from, w.to, s),
      w.compare ? this.productionRows(w.compare.from, w.compare.to, s) : Promise.resolve(null),
      this.cohort(w.from, w.to, o),
      w.compare ? this.cohort(w.compare.from, w.compare.to, o) : Promise.resolve(null),
      this.openOrders(o),
      this.dataSource.query(
        `SELECT ${DAY('mo.done_at')} d, mo.quantity qty, p.unit_id unitId
         FROM manufacturing_orders mo JOIN products p ON p.id = mo.product_id
         WHERE mo.status = 'done' AND DATE(mo.done_at) BETWEEN ? AND ?${o.sql}`,
        [w.from, w.to, ...o.params],
      ) as Promise<Row[]>,
      this.units(),
      this.lifecycle(w.from, w.to, o),
    ]);

    // ── produced (movements) ──
    const producedTotals = (rows: Row[]) => {
      const qty = new UnitTotals();
      const cost = new UnitTotals();
      const orders = new Map<string, number>();
      let value = 0;
      for (const r of rows) {
        qty.add(str(r.unitId), num(r.qty));
        cost.add(str(r.unitId), num(r.value));
        value += num(r.value);
        orders.set(String(r.orderId), (orders.get(String(r.orderId)) ?? 0) + num(r.qty));
      }
      return { qty, cost, value: round2(value), orders: [...orders.values()].filter((v) => v > 0.0005).length };
    };
    const cur = producedTotals(prod);
    const prev = cmpProd ? producedTotals(cmpProd) : null;
    const unitKeys = [...new Set([...cur.qty.keys(), ...(prev?.qty.keys() ?? [])])];
    const produced = unitKeys
      .map((u) => {
        const quantity = cur.qty.get(u);
        const cost = round2(cur.cost.get(u));
        return {
          ...this.unit(units, u),
          quantity,
          previous: prev ? prev.qty.get(u) : null,
          cost,
          averageUnitCost: quantity > 0.0005 ? round2(cost / quantity) : null,
        };
      })
      .filter((x) => Math.abs(x.quantity) > 0.0005 || Math.abs(x.previous ?? 0) > 0.0005);

    // ── the period's orders (order date) ──
    const cohortKpis = (rows: Row[]) => {
      const created = rows.length;
      const cancelled = rows.filter((r) => r.status === 'cancelled').length;
      const completed = rows.filter((r) => r.status === 'produced' || r.status === 'done').length;
      return { created, cancelled, completed, eligible: created - cancelled, rate: rate(completed, created - cancelled) };
    };
    const ck = cohortKpis(cohort);
    const pk = cmpCohort ? cohortKpis(cmpCohort) : null;

    // ── now: open orders, backlog, delays ──
    const pending = new UnitTotals();
    const inProgress = new UnitTotals();
    let pendingCount = 0;
    let inProgressCount = 0;
    const delayed: Row[] = [];
    let dueSoon = 0;
    const soon = this.shift(today, 7);
    for (const r of open) {
      const u = str(r.unitId);
      if (r.status === 'new') {
        pendingCount++;
        pending.add(u, num(r.qty));
      } else {
        inProgressCount++;
        inProgress.add(u, num(r.qty));
      }
      const late = daysLate(str(r.deliveryDate), today);
      if (late > 0) delayed.push({ ...r, daysLate: late });
      else if (r.deliveryDate && String(r.deliveryDate) <= soon) dueSoon++;
    }
    const openUnits = [...new Set([...pending.keys(), ...inProgress.keys()])];
    delayed.sort((a, b) => num(b.daysLate) - num(a.daysLate));

    // ── trend ──
    const keys = groupKeys(w.from, w.to, grouping);
    const idx = new Map(keys.map((k, i) => [k, i]));
    const trendUnits = new Set<string>();
    const blank = () => keys.map(() => 0);
    const planned = blank();
    const plannedOrders = blank();
    const producedQ = blank();
    const producedV = blank();
    const producedOrders = keys.map(() => new Set<string>());
    const completed = blank();
    const completedOrders = blank();
    for (const r of cohort) {
      if (r.status === 'cancelled') continue;
      const i = idx.get(groupKey(String(r.d), grouping));
      if (i == null) continue;
      planned[i] += num(r.qty);
      plannedOrders[i]++;
      trendUnits.add(str(r.unitId) ?? '');
    }
    for (const r of prod) {
      const i = idx.get(groupKey(String(r.d), grouping));
      if (i == null) continue;
      producedQ[i] += num(r.qty);
      producedV[i] += num(r.value);
      if (num(r.qty) > 0) producedOrders[i].add(String(r.orderId));
      trendUnits.add(str(r.unitId) ?? '');
    }
    for (const r of closed) {
      const i = idx.get(groupKey(String(r.d), grouping));
      if (i == null) continue;
      completed[i] += num(r.qty);
      completedOrders[i]++;
      trendUnits.add(str(r.unitId) ?? '');
    }
    // comparison: produced quantity of the comparison window, bucket by bucket
    const prevProduced: (number | null)[] = keys.map(() => null);
    if (w.compare && cmpProd) {
      const cmpKeys = groupKeys(w.compare.from, w.compare.to, grouping);
      const cIdx = new Map(cmpKeys.map((k, i) => [k, i]));
      const vals = cmpKeys.map(() => 0);
      for (const r of cmpProd) {
        const i = cIdx.get(groupKey(String(r.d), grouping));
        if (i != null) vals[i] += num(r.qty);
      }
      for (let i = 0; i < keys.length; i++) prevProduced[i] = i < vals.length ? round3(vals[i]) : null;
    }
    const trend = keys.map((bucket, i) => ({
      bucket,
      planned: round3(planned[i]),
      produced: round3(producedQ[i]),
      completed: round3(completed[i]),
      plannedOrders: plannedOrders[i],
      producedOrders: producedOrders[i].size,
      completedOrders: completedOrders[i],
      productionCost: round2(producedV[i]),
      previousProduced: prevProduced[i],
    }));

    // ── statuses of the period's orders ──
    const statusMap = new Map<string, { count: number; qty: UnitTotals }>();
    for (const r of cohort) {
      const st = String(r.status);
      const e = statusMap.get(st) ?? { count: 0, qty: new UnitTotals() };
      e.count++;
      e.qty.add(str(r.unitId), num(r.qty));
      statusMap.set(st, e);
    }
    const cohortUnits = new Set(cohort.map((r) => str(r.unitId) ?? ''));
    const statuses = ['new', 'in_progress', 'produced', 'done', 'cancelled']
      .filter((st) => statusMap.has(st))
      .map((st) => {
        const e = statusMap.get(st)!;
        const only = cohortUnits.size === 1 ? [...cohortUnits][0] : null;
        return { status: st, count: e.count, share: rate(e.count, cohort.length), quantity: cohortUnits.size === 1 ? e.qty.get(only || null) : null };
      });

    // ── efficiency of what was produced in the period ──
    const eff = await this.efficiency(prod);

    return {
      period: { from: w.from, to: w.to },
      compare: w.compare,
      grouping,
      today,
      kpis: {
        ordersCreated: compareValues(ck.created, pk ? pk.created : null),
        completedOrders: compareValues(ck.completed, pk ? pk.completed : null),
        cancelledOrders: ck.cancelled,
        completionRate: { value: ck.rate, previous: pk ? pk.rate : null },
        producedOrders: compareValues(cur.orders, prev ? prev.orders : null),
        productionCost: compareValues(cur.value, prev ? prev.value : null),
        averageOrderCost: cur.orders ? round2(cur.value / cur.orders) : null,
      },
      produced,
      now: {
        pending: { count: pendingCount, quantities: openUnits.map((u) => ({ ...this.unit(units, u), quantity: pending.get(u) })).filter((x) => x.quantity > 0) },
        inProgress: { count: inProgressCount, quantities: openUnits.map((u) => ({ ...this.unit(units, u), quantity: inProgress.get(u) })).filter((x) => x.quantity > 0) },
        remaining: openUnits.map((u) => ({ ...this.unit(units, u), quantity: round3(pending.get(u) + inProgress.get(u)) })),
        overdue: delayed.length,
        dueSoon,
      },
      delayed: delayed.slice(0, 50).map((r) => ({
        id: String(r.id),
        orderNumber: str(r.orderNumber),
        productId: String(r.productId),
        productName: str(r.productName),
        customerName: str(r.customerName),
        factory: str(r.factory),
        quantity: round3(num(r.qty)),
        ...this.unitOf(units, str(r.unitId)),
        deliveryDate: str(r.deliveryDate),
        daysLate: num(r.daysLate),
        status: String(r.status),
        stage: str(r.stage),
      })),
      trend,
      trendComparable: trendUnits.size <= 1,
      statuses,
      efficiency: { ...eff, plannedOrders: ck.eligible, completedOrders: ck.completed, completionRate: ck.rate },
      lifecycle: lifecycle.map((l) => ({ ...this.unit(units, l.unitId), ...l })),
    };
  }

  // =========================================================
  // ORDERS — paginated table
  // =========================================================
  async orders(q: ManufacturingDashboardQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    const today = businessToday();
    const o = this.orderScope(q, scope, 'mo.warehouse_id');
    const page = q.page ?? 1;
    const perPage = q.perPage ?? 25;
    let where = `mo.order_date BETWEEN ? AND ?${o.sql}`;
    const params: unknown[] = [w.from, w.to, ...o.params];
    if (q.search?.trim()) {
      const like = `%${q.search.trim()}%`;
      where += ` AND (mo.order_number LIKE ? OR mo.product_name LIKE ? OR p.code LIKE ? OR mo.customer_name LIKE ? OR mo.source_number LIKE ?)`;
      params.push(like, like, like, like, like);
    }
    const base = where;
    const baseParams = [...params];
    if (q.status === 'late') {
      where += ` AND mo.status IN ${OPEN} AND mo.delivery_date < ?`;
      params.push(today);
    } else if (q.status) {
      where += ' AND mo.status = ?';
      params.push(q.status);
    }
    const sort = ORDER_SORT_SQL[q.sortField ?? 'orderDate'];
    const dir = q.sortOrder === 'asc' ? 'ASC' : 'DESC';

    const [rows, total, counts, units] = await Promise.all([
      this.dataSource.query(
        `SELECT mo.id, mo.order_number orderNumber, ${DAY('mo.order_date')} orderDate, mo.product_id productId, mo.product_name productName,
                p.code productCode, p.name_en productNameEn, p.unit_id unitId, mo.customer_id customerId, mo.customer_name customerName,
                mo.quantity qty, ${DAY('mo.delivery_date')} deliveryDate, mo.status, mo.source_type sourceType, mo.source_id sourceId, mo.source_number sourceNumber,
                mo.factory_supplier_id factoryId, mo.factory_supplier_name factory, ${DAY('mo.started_at')} startedAt, ${PRODUCTION_DATE} productionDate,
                ${DAY('mo.done_at')} doneAt, mo.total_cost totalCost, mo.estimated_cost estimatedSnapshot, mo.manufacturing_fee fee, mo.current_stage_name stage, mo.stages_done stagesDone,
                mo.stages_total stagesTotal, ${DELIVERED} delivered
         FROM manufacturing_orders mo JOIN products p ON p.id = mo.product_id
         WHERE ${where}
         ORDER BY ${sort} ${dir}, mo.order_number ${dir}
         LIMIT ? OFFSET ?`,
        [...params, perPage, (page - 1) * perPage],
      ) as Promise<Row[]>,
      this.dataSource.query(`SELECT COUNT(*) n FROM manufacturing_orders mo JOIN products p ON p.id = mo.product_id WHERE ${where}`, params) as Promise<Row[]>,
      this.dataSource.query(
        `SELECT mo.status, COUNT(*) n, SUM(mo.status IN ${OPEN} AND mo.delivery_date < ?) late
         FROM manufacturing_orders mo JOIN products p ON p.id = mo.product_id WHERE ${base} GROUP BY mo.status`,
        [today, ...baseParams],
      ) as Promise<Row[]>,
      this.units(),
    ]);

    // Open orders: today's estimate (components at today's cost + fee + direct material + planned labour).
    const openIds = rows.filter((r) => r.status === 'new' || r.status === 'in_progress').map((r) => String(r.id));
    const estimates = await this.production.estimatedTotals(openIds);

    const statusCounts: Record<string, number> = { new: 0, in_progress: 0, produced: 0, done: 0, cancelled: 0, late: 0 };
    for (const c of counts) {
      statusCounts[String(c.status)] = num(c.n);
      statusCounts.late += num(c.late);
    }

    return {
      rows: rows.map((r) => {
        const qty = round3(num(r.qty));
        const isProduced = r.status === 'produced' || r.status === 'done';
        const open = r.status === 'new' || r.status === 'in_progress';
        const est = estimates.get(String(r.id));
        return {
          id: String(r.id),
          orderNumber: str(r.orderNumber),
          orderDate: str(r.orderDate),
          productId: String(r.productId),
          productName: str(r.productName),
          productNameEn: str(r.productNameEn),
          productCode: str(r.productCode),
          ...this.unitOf(units, str(r.unitId)),
          customerId: str(r.customerId),
          customerName: str(r.customerName),
          invoiceId: r.sourceType === 'sales_invoice' ? str(r.sourceId) : null,
          invoiceNumber: str(r.sourceNumber),
          factory: str(r.factory),
          quantity: qty,
          producedQuantity: isProduced ? qty : 0,
          remainingQuantity: open ? qty : 0,
          deliveredQuantity: round3(num(r.delivered)),
          startedAt: str(r.startedAt),
          deliveryDate: str(r.deliveryDate),
          productionDate: isProduced ? str(r.productionDate) : null,
          doneAt: str(r.doneAt),
          status: String(r.status),
          daysLate: open ? daysLate(str(r.deliveryDate), today) : 0,
          stage: str(r.stage),
          stagesDone: num(r.stagesDone),
          stagesTotal: num(r.stagesTotal),
          actualCost: isProduced ? round2(num(r.totalCost)) : null,
          estimatedCost: open && est != null ? round2(est) : null,
          // The estimate snapshotted at production (null for orders produced before it existed).
          estimateAtProduction: isProduced && r.estimatedSnapshot != null ? round2(num(r.estimatedSnapshot)) : null,
        };
      }),
      total: num(total[0]?.n),
      page,
      perPage,
      statusCounts,
    };
  }

  // =========================================================
  // PRODUCTS — what is manufactured, how much, at what cost
  // =========================================================
  async products(q: ManufacturingDashboardQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    const s = this.orderScope(q, scope, 'm.warehouse_id');
    const o = this.orderScope(q, scope, 'mo.warehouse_id');
    const [made, ordered, openRows, last, units] = await Promise.all([
      this.dataSource.query(
        `SELECT mo.product_id id, SUM(${SIGNED_QTY}) qty, SUM(${SIGNED_VALUE}) value
         ${PRODUCTION_FROM} AND m.movement_date BETWEEN ? AND ?${s.sql}
         GROUP BY mo.product_id`,
        [w.from, w.to, ...s.params],
      ) as Promise<Row[]>,
      this.dataSource.query(
        `SELECT mo.product_id id, SUM(mo.status <> 'cancelled') orders, SUM(CASE WHEN mo.status <> 'cancelled' THEN mo.quantity ELSE 0 END) planned,
                SUM(mo.status IN ${PRODUCED}) completed
         FROM manufacturing_orders mo WHERE mo.order_date BETWEEN ? AND ?${o.sql} GROUP BY mo.product_id`,
        [w.from, w.to, ...o.params],
      ) as Promise<Row[]>,
      this.dataSource.query(
        `SELECT mo.product_id id, SUM(mo.quantity) qty, COUNT(*) orders FROM manufacturing_orders mo
         WHERE mo.status IN ${OPEN}${o.sql} GROUP BY mo.product_id`,
        o.params,
      ) as Promise<Row[]>,
      this.dataSource.query(
        `SELECT mo.product_id id, ${DAY('MAX(m.movement_date)')} d ${PRODUCTION_FROM} AND m.direction = 'in' AND mo.status IN ${PRODUCED}
           AND m.movement_date <= ?${s.sql} GROUP BY mo.product_id`,
        [w.to, ...s.params],
      ) as Promise<Row[]>,
      this.units(),
    ]);
    const ids = [...new Set([...made, ...ordered].map((r) => String(r.id)))];
    if (!ids.length) return { rows: [] };
    const info = new Map(
      ((await this.dataSource.query(`SELECT id, code, name, name_en nameEn, unit_id unitId FROM products WHERE id IN (?)`, [ids])) as Row[]).map((r) => [String(r.id), r]),
    );
    const by = (rows: Row[]) => new Map(rows.map((r) => [String(r.id), r]));
    const mm = by(made);
    const om = by(ordered);
    const opm = by(openRows);
    const lm = by(last);
    const rows = ids.map((id) => {
      const p = info.get(id) ?? {};
      const qty = round3(num(mm.get(id)?.qty));
      const cost = round2(num(mm.get(id)?.value));
      return {
        productId: id,
        code: str(p.code),
        name: str(p.name),
        nameEn: str(p.nameEn),
        ...this.unitOf(units, str(p.unitId)),
        orders: num(om.get(id)?.orders),
        completedOrders: num(om.get(id)?.completed),
        plannedQuantity: round3(num(om.get(id)?.planned)),
        producedQuantity: qty,
        productionCost: cost,
        averageUnitCost: qty > 0.0005 ? round2(cost / qty) : null,
        openOrders: num(opm.get(id)?.orders),
        remainingQuantity: round3(num(opm.get(id)?.qty)),
        lastProductionDate: str(lm.get(id)?.d),
      };
    });
    rows.sort((a, b) => b.producedQuantity - a.producedQuantity || b.productionCost - a.productionCost || b.orders - a.orders);
    return { rows };
  }

  // =========================================================
  // COSTS — breakdown of actual cost, most expensive orders
  // =========================================================
  async costs(q: ManufacturingDashboardQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    const s = this.orderScope(q, scope, 'm.warehouse_id');
    const cost = (from: string, to: string) =>
      this.dataSource.query(
        `SELECT mo.id, SUM(${SIGNED_QTY}) qty, mo.total_cost totalCost, mo.manufacturing_fee fee, mo.direct_material_cost direct,
                mo.labor_cost labor, mo.factory_supplier_id factoryId
         ${PRODUCTION_FROM} AND m.movement_date BETWEEN ? AND ?${s.sql}
         GROUP BY mo.id, mo.total_cost, mo.manufacturing_fee, mo.direct_material_cost, mo.labor_cost, mo.factory_supplier_id`,
        [from, to, ...s.params],
      ) as Promise<Row[]>;
    const [cur, prev, top, units, est] = await Promise.all([
      cost(w.from, w.to),
      w.compare ? cost(w.compare.from, w.compare.to) : Promise.resolve(null),
      this.dataSource.query(
        `SELECT mo.id, mo.order_number orderNumber, mo.product_id productId, mo.product_name productName, p.name_en productNameEn,
                p.unit_id unitId, mo.quantity qty, mo.total_cost totalCost, mo.status, mo.factory_supplier_name factory,
                ${DAY('MIN(m.movement_date)')} productionDate
         ${PRODUCTION_FROM} AND m.direction = 'in' AND mo.status IN ${PRODUCED} AND m.movement_date BETWEEN ? AND ?${s.sql}
         GROUP BY mo.id, mo.order_number, mo.product_id, mo.product_name, p.name_en, p.unit_id, mo.quantity, mo.total_cost, mo.status, mo.factory_supplier_name
         ORDER BY mo.total_cost DESC LIMIT 10`,
        [w.from, w.to, ...s.params],
      ) as Promise<Row[]>,
      this.units(),
      // Produced in the period, with the estimate snapshotted at production.
      this.dataSource.query(
        `SELECT mo.id, mo.order_number orderNumber, mo.product_id productId, mo.product_name productName, p.name_en productNameEn,
                mo.total_cost totalCost, mo.estimated_cost estimated, ${DAY('MIN(m.movement_date)')} productionDate
         ${PRODUCTION_FROM} AND m.direction = 'in' AND mo.status IN ${PRODUCED} AND m.movement_date BETWEEN ? AND ?${s.sql}
         GROUP BY mo.id, mo.order_number, mo.product_id, mo.product_name, p.name_en, mo.total_cost, mo.estimated_cost`,
        [w.from, w.to, ...s.params],
      ) as Promise<Row[]>,
    ]);
    const breakdown = (rows: Row[]) => {
      const b: CostBreakdown = emptyBreakdown();
      for (const r of rows) {
        const sign = Math.sign(num(r.qty));
        if (!sign) continue;
        addCost(b, { totalCost: num(r.totalCost), fee: num(r.fee), directMaterial: num(r.direct), labor: num(r.labor), external: !!r.factoryId }, sign);
      }
      return roundBreakdown(b);
    };
    const b = breakdown(cur);
    const pb = prev ? breakdown(prev) : null;
    const total = round2(Object.values(b).reduce((x, v) => x + v, 0));
    return {
      period: { from: w.from, to: w.to },
      compare: w.compare,
      total: compareValues(total, pb ? round2(Object.values(pb).reduce((x, v) => x + v, 0)) : null),
      breakdown: (Object.keys(b) as (keyof CostBreakdown)[]).map((k) => ({ key: k, value: b[k], share: rate(b[k], total), previous: pb ? pb[k] : null })),
      topOrders: top.map((r) => {
        const qty = round3(num(r.qty));
        const c = round2(num(r.totalCost));
        return {
          id: String(r.id),
          orderNumber: str(r.orderNumber),
          productId: String(r.productId),
          productName: str(r.productName),
          productNameEn: str(r.productNameEn),
          ...this.unitOf(units, str(r.unitId)),
          quantity: qty,
          totalCost: c,
          unitCost: qty > 0 ? round2(c / qty) : null,
          status: String(r.status),
          factory: str(r.factory),
          productionDate: str(r.productionDate),
        };
      }),
      variance: costVariance(est),
      varianceAvailable: est.some((r) => r.estimated != null),
    };
  }

  // =========================================================
  // MATERIALS — raw-material consumption from the stock ledger
  // =========================================================
  async materials(q: ManufacturingDashboardQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    const grouping: Grouping = q.grouping ?? autoGrouping(w.from, w.to);
    const s = this.orderScope(q, scope, 'm.warehouse_id');
    // Stock "now" in the warehouses of the scope (branch / warehouse filters through the warehouse).
    const b = branchWhere('w.branch_id', q.branchId, scope);
    let stockWhere = b.sql;
    const stockParams = [...b.params];
    if (q.warehouseId) {
      stockWhere += ' AND w.id = ?';
      stockParams.push(q.warehouseId);
    }
    const [rows, byDay, units] = await Promise.all([
      this.dataSource.query(
        `SELECT m.product_id id, p.code, p.name, p.name_en nameEn, p.unit_id unitId, p.product_type type,
                SUM(-${SIGNED_QTY}) qty, SUM(-${SIGNED_VALUE}) value, COUNT(DISTINCT CASE WHEN m.direction = 'out' THEN mo.id END) orders,
                ${DAY('MAX(m.movement_date)')} lastUsed
         ${CONSUMPTION_FROM} AND m.movement_date BETWEEN ? AND ?${s.sql}
         GROUP BY m.product_id, p.code, p.name, p.name_en, p.unit_id, p.product_type`,
        [w.from, w.to, ...s.params],
      ) as Promise<Row[]>,
      this.dataSource.query(
        `SELECT ${DAY('m.movement_date')} d, SUM(-${SIGNED_VALUE}) value
         ${CONSUMPTION_FROM} AND m.movement_date BETWEEN ? AND ?${s.sql} GROUP BY m.movement_date`,
        [w.from, w.to, ...s.params],
      ) as Promise<Row[]>,
      this.units(),
    ]);
    const used = rows.filter((r) => Math.abs(num(r.qty)) > 0.0005 || Math.abs(num(r.value)) >= 0.005);
    const ids = used.map((r) => String(r.id));
    const stock = ids.length
      ? ((await this.dataSource.query(
          `SELECT a.id, a.qty, a.reserved, ${statusSql('a.qty', 'a.reserved')} status FROM (
             SELECT ws.product_id id, SUM(ws.quantity) qty, SUM(GREATEST(ws.reserved_quantity, 0)) reserved
             FROM warehouse_stock ws JOIN warehouses w ON w.id = ws.warehouse_id
             WHERE ws.product_id IN (?)${stockWhere} GROUP BY ws.product_id) a
           JOIN products p ON p.id = a.id`,
          [ids, ...stockParams],
        )) as Row[])
      : [];
    const sm = new Map(stock.map((r) => [String(r.id), r]));
    const total = round2(used.reduce((x, r) => x + num(r.value), 0));
    const keys = groupKeys(w.from, w.to, grouping);
    const idx = new Map(keys.map((k, i) => [k, i]));
    const series = keys.map(() => 0);
    for (const r of byDay) {
      const i = idx.get(groupKey(String(r.d), grouping));
      if (i != null) series[i] += num(r.value);
    }
    return {
      period: { from: w.from, to: w.to },
      grouping,
      totalCost: total,
      trend: keys.map((bucket, i) => ({ bucket, cost: round2(series[i]) })),
      rows: used
        .map((r) => {
          const st = sm.get(String(r.id));
          const onHand = round3(num(st?.qty));
          const reserved = round3(num(st?.reserved));
          return {
            productId: String(r.id),
            code: str(r.code),
            name: str(r.name),
            nameEn: str(r.nameEn),
            type: str(r.type),
            ...this.unitOf(units, str(r.unitId)),
            quantity: round3(num(r.qty)),
            cost: round2(num(r.value)),
            share: rate(num(r.value), total),
            orders: num(r.orders),
            lastUsed: str(r.lastUsed),
            onHand,
            available: round3(onHand - reserved),
            stockStatus: st ? String(st.status) : 'out',
          };
        })
        .sort((a, b) => b.cost - a.cost),
    };
  }

  // =========================================================
  // PARTNERS — factories (external) and internal production stages
  // =========================================================
  async partners(q: ManufacturingDashboardQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    const today = businessToday();
    const o = this.orderScope(q, scope, 'mo.warehouse_id');
    const [orders, stages, units] = await Promise.all([
      this.dataSource.query(
        `SELECT mo.id, mo.factory_supplier_id factoryId, mo.factory_supplier_name factory, mo.status, mo.quantity qty, p.unit_id unitId,
                mo.manufacturing_fee fee, mo.total_cost totalCost, ${DAY('mo.delivery_date')} deliveryDate, ${DAY('mo.started_at')} startedAt,
                ${DAY('mo.order_date')} orderDate, ${PRODUCTION_DATE} productionDate
         FROM manufacturing_orders mo JOIN products p ON p.id = mo.product_id
         WHERE mo.order_date BETWEEN ? AND ?${o.sql}`,
        [w.from, w.to, ...o.params],
      ) as Promise<Row[]>,
      this.dataSource.query(
        `SELECT s.stage_id stageId, s.stage_name stageName,
                SUM(s.status = 'done' AND DATE(s.completed_at) BETWEEN ? AND ?) completed,
                AVG(CASE WHEN s.status = 'done' AND DATE(s.completed_at) BETWEEN ? AND ? AND s.started_at IS NOT NULL
                         THEN DATEDIFF(s.completed_at, s.started_at) END) avgDays,
                AVG(CASE WHEN s.status = 'done' AND DATE(s.completed_at) BETWEEN ? AND ? THEN s.expected_days END) expectedDays,
                SUM(s.status = 'done' AND DATE(s.completed_at) BETWEEN ? AND ? AND s.expected_days IS NOT NULL AND s.started_at IS NOT NULL
                    AND DATEDIFF(s.completed_at, s.started_at) > s.expected_days) late,
                SUM(CASE WHEN s.status = 'done' AND DATE(s.completed_at) BETWEEN ? AND ? THEN COALESCE(s.wage_amount, 0) ELSE 0 END) wages,
                SUM(s.status = 'in_progress' AND mo.status IN ${OPEN}) inProgress
         FROM manufacturing_order_stages s JOIN manufacturing_orders mo ON mo.id = s.manufacturing_order_id
         WHERE s.deleted_at IS NULL${o.sql}
         GROUP BY s.stage_id, s.stage_name`,
        [w.from, w.to, w.from, w.to, w.from, w.to, w.from, w.to, w.from, w.to, ...o.params],
      ) as Promise<Row[]>,
      this.units(),
    ]);

    interface Acc {
      id: string | null;
      name: string | null;
      orders: number;
      cancelled: number;
      produced: number;
      open: number;
      late: number;
      onTime: number;
      withDue: number;
      qty: UnitTotals;
      durations: number[];
      fees: number;
      cost: number;
    }
    const map = new Map<string, Acc>();
    for (const r of orders) {
      const key = str(r.factoryId) ?? '';
      const a: Acc = map.get(key) ?? { id: str(r.factoryId), name: str(r.factory), orders: 0, cancelled: 0, produced: 0, open: 0, late: 0, onTime: 0, withDue: 0, qty: new UnitTotals(), durations: [], fees: 0, cost: 0 };
      a.orders++;
      const st = String(r.status);
      if (st === 'cancelled') {
        a.cancelled++;
        map.set(key, a);
        continue;
      }
      a.qty.add(str(r.unitId), num(r.qty));
      a.fees += num(r.fee);
      if (st === 'new' || st === 'in_progress') {
        a.open++;
        if (daysLate(str(r.deliveryDate), today) > 0) a.late++;
      } else if (r.productionDate) {
        a.produced++;
        a.cost += num(r.totalCost);
        const start = str(r.startedAt) ?? str(r.orderDate)!;
        a.durations.push(Math.max(0, daysBetween(start, String(r.productionDate))));
        const ot = onTime(String(r.productionDate), str(r.deliveryDate));
        if (ot !== null) {
          a.withDue++;
          if (ot) a.onTime++;
          else a.late++;
        }
      }
      map.set(key, a);
    }
    const factories = [...map.values()]
      .map((a) => ({
        factoryId: a.id,
        name: a.name,
        internal: !a.id,
        orders: a.orders,
        cancelled: a.cancelled,
        produced: a.produced,
        open: a.open,
        late: a.late,
        onTimeRate: rate(a.onTime, a.withDue),
        averageDays: mean(a.durations),
        quantities: a.qty.keys().map((u) => ({ ...this.unit(units, u), quantity: a.qty.get(u) })),
        fees: round2(a.fees),
        producedCost: round2(a.cost),
        averageOrderCost: a.produced ? round2(a.cost / a.produced) : null,
      }))
      .sort((x, y) => Number(x.internal) - Number(y.internal) || y.orders - x.orders);

    return {
      period: { from: w.from, to: w.to },
      factories,
      stages: stages
        .map((r) => ({
          stageId: str(r.stageId),
          name: str(r.stageName),
          completed: num(r.completed),
          inProgress: num(r.inProgress),
          averageDays: r.avgDays == null ? null : Math.round(num(r.avgDays) * 10) / 10,
          expectedDays: r.expectedDays == null ? null : Math.round(num(r.expectedDays) * 10) / 10,
          late: num(r.late),
          wages: round2(num(r.wages)),
        }))
        .filter((x) => x.completed || x.inProgress)
        .sort((a, b) => b.completed - a.completed),
    };
  }

  // =========================================================
  // helpers
  // =========================================================
  /** Order-side scope: not deleted, the branch filter and the caller's branches, the warehouse (by `warehouseCol`). */
  private orderScope(q: ManufacturingDashboardQueryDto, scope: BranchScope, warehouseCol: string): SqlPart {
    const b = branchWhere('mo.branch_id', q.branchId, scope);
    let sql = ' AND mo.deleted_at IS NULL' + b.sql;
    const params = [...b.params];
    if (q.warehouseId) {
      sql += ` AND ${warehouseCol} = ?`;
      params.push(q.warehouseId);
    }
    return { sql, params };
  }

  /** Net production per day and order (output − reversal), at the cost it moved at. */
  private productionRows(from: string, to: string, s: SqlPart): Promise<Row[]> {
    return this.dataSource.query(
      `SELECT ${DAY('m.movement_date')} d, mo.id orderId, mo.product_id productId, p.unit_id unitId,
              SUM(${SIGNED_QTY}) qty, SUM(${SIGNED_VALUE}) value
       ${PRODUCTION_FROM} AND m.movement_date BETWEEN ? AND ?${s.sql}
       GROUP BY m.movement_date, mo.id, mo.product_id, p.unit_id`,
      [from, to, ...s.params],
    ) as Promise<Row[]>;
  }

  /** The orders dated in a window (any status). */
  private cohort(from: string, to: string, o: SqlPart): Promise<Row[]> {
    return this.dataSource.query(
      `SELECT mo.id, mo.status, mo.quantity qty, p.unit_id unitId, ${DAY('mo.order_date')} d
       FROM manufacturing_orders mo JOIN products p ON p.id = mo.product_id
       WHERE mo.order_date BETWEEN ? AND ?${o.sql}`,
      [from, to, ...o.params],
    ) as Promise<Row[]>;
  }

  /** Every open order now (new / in progress), whatever its date. */
  private openOrders(o: SqlPart): Promise<Row[]> {
    return this.dataSource.query(
      `SELECT mo.id, mo.order_number orderNumber, mo.product_id productId, mo.product_name productName, mo.customer_name customerName,
              mo.factory_supplier_name factory, mo.quantity qty, p.unit_id unitId, ${DAY('mo.delivery_date')} deliveryDate, mo.status,
              mo.current_stage_name stage
       FROM manufacturing_orders mo JOIN products p ON p.id = mo.product_id
       WHERE mo.status IN ${OPEN}${o.sql}`,
      o.params,
    ) as Promise<Row[]>;
  }

  /** Lead time, execution time and on-time rate of the orders produced in the period. */
  private async efficiency(prod: Row[]) {
    const net = new Map<string, { qty: number; date: string }>();
    for (const r of prod) {
      const id = String(r.orderId);
      const e = net.get(id) ?? { qty: 0, date: String(r.d) };
      e.qty += num(r.qty);
      if (num(r.qty) > 0 && String(r.d) < e.date) e.date = String(r.d);
      net.set(id, e);
    }
    const ids = [...net.entries()].filter(([, e]) => e.qty > 0.0005).map(([id]) => id);
    if (!ids.length) return { producedOrders: 0, averageLeadDays: null, averageExecutionDays: null, withDueDate: 0, onTime: 0, onTimeRate: null, lateProduced: 0 };
    const info = (await this.dataSource.query(
      `SELECT id, ${DAY('order_date')} orderDate, ${DAY('started_at')} startedAt, ${DAY('delivery_date')} deliveryDate FROM manufacturing_orders WHERE id IN (?)`,
      [ids],
    )) as Row[];
    const lead: number[] = [];
    const exec: number[] = [];
    let withDue = 0;
    let ok = 0;
    for (const r of info) {
      const d = net.get(String(r.id))!.date;
      lead.push(Math.max(0, daysBetween(String(r.orderDate), d)));
      if (r.startedAt) exec.push(Math.max(0, daysBetween(String(r.startedAt), d)));
      const ot = onTime(d, str(r.deliveryDate));
      if (ot !== null) {
        withDue++;
        if (ot) ok++;
      }
    }
    return {
      producedOrders: ids.length,
      averageLeadDays: mean(lead),
      averageExecutionDays: mean(exec),
      withDueDate: withDue,
      onTime: ok,
      onTimeRate: rate(ok, withDue),
      lateProduced: withDue - ok,
    };
  }

  /**
   * Production lifecycle of the period's orders (not cancelled), per unit:
   * planned → produced → delivered to the customer / waiting for delivery, and
   * produced for stock (orders with no sales-invoice line).
   */
  private async lifecycle(from: string, to: string, o: SqlPart) {
    const rows = (await this.dataSource.query(
      `SELECT p.unit_id unitId, mo.status, mo.quantity qty, mo.sales_invoice_item_id IS NOT NULL linked, ${DELIVERED} delivered, ${OWED} owed
       FROM manufacturing_orders mo JOIN products p ON p.id = mo.product_id
       WHERE mo.order_date BETWEEN ? AND ? AND mo.status <> 'cancelled'${o.sql}`,
      [from, to, ...o.params],
    )) as Row[];
    const acc = new Map<string, { planned: number; produced: number; delivered: number; awaitingDelivery: number; forStock: number; inProduction: number }>();
    for (const r of rows) {
      const k = str(r.unitId) ?? '';
      const a = acc.get(k) ?? { planned: 0, produced: 0, delivered: 0, awaitingDelivery: 0, forStock: 0, inProduction: 0 };
      const qty = num(r.qty);
      a.planned += qty;
      const made = r.status === 'produced' || r.status === 'done';
      if (made) {
        a.produced += qty;
        if (num(r.linked)) {
          a.delivered += num(r.delivered);
          a.awaitingDelivery += Math.min(num(r.owed), qty);
        } else a.forStock += qty;
      } else a.inProduction += qty;
      acc.set(k, a);
    }
    return [...acc.entries()].map(([k, a]) => ({
      unitId: k || null,
      planned: round3(a.planned),
      inProduction: round3(a.inProduction),
      produced: round3(a.produced),
      delivered: round3(a.delivered),
      awaitingDelivery: round3(a.awaitingDelivery),
      forStock: round3(a.forStock),
    }));
  }

  private async units(): Promise<Map<string, UnitName>> {
    const rows = (await this.dataSource.query('SELECT id, name, name_en nameEn FROM units')) as Row[];
    return new Map(rows.map((r) => [String(r.id), { id: String(r.id), name: str(r.name), nameEn: str(r.nameEn) }]));
  }

  private unit(units: Map<string, UnitName>, id: string | null) {
    const u = id ? units.get(id) : undefined;
    return { unitId: id, unit: u?.name ?? null, unitEn: u?.nameEn ?? null };
  }

  /** Unit fields for a row (without the id). */
  private unitOf(units: Map<string, UnitName>, id: string | null) {
    const u = id ? units.get(id) : undefined;
    return { unit: u?.name ?? null, unitEn: u?.nameEn ?? null };
  }

  private shift(iso: string, days: number): string {
    const [y, m, d] = iso.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
  }
}
