import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { BranchScope } from '../../common/utils/branch-scope.util';
import { businessToday } from '../../common/utils/business-date.util';
import { FinancialCenterLedgerService } from '../financial-center/financial-center-ledger.service';
import { Grouping, autoGrouping, groupKey, groupKeys } from '../sales-dashboard/sales-dashboard-math';
import { InventoryDashboardQueryDto } from './dto/inventory-dashboard-query.dto';
import { InventoryDashboardService, Row } from './inventory-dashboard.service';
import { InventoryAnalysisService } from './inventory-analysis.service';
import { EPS, QTY_EPS, compareValues, round2, round3 } from './inventory-dashboard-math';
import { CONSUMPTION_ROW, MOVEMENT_JOINS, STOCK_PRODUCT, branchWhere, num, productWhere, scopeWhere } from './inventory-dashboard-sql';

const str = (v: unknown): string | null => (v == null || v === '' ? null : String(v));
const OPEN_ORDER = `mo.status IN ('new', 'in_progress')`;
const ROWS_MAX = 2000;
/** Signed consumption value: a component issued counts +, one given back −. */
const CONSUMED_VALUE = `(CASE WHEN m.direction = 'out' THEN 1 ELSE -1 END) * m.quantity * m.unit_cost`;
const CONSUMED_QTY = `(CASE WHEN m.direction = 'out' THEN 1 ELSE -1 END) * m.quantity`;

/**
 * Inventory dashboard, phases 5–6 — the stock side of manufacturing (raw
 * materials, consumption, open-order requirements and shortages, finished and
 * made-to-order goods, orders awaiting production) and inventory adjustments.
 */
@Injectable()
export class InventoryOperationsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly ledger: FinancialCenterLedgerService,
    private readonly base: InventoryDashboardService,
    private readonly analysis: InventoryAnalysisService,
  ) {}

  // =========================================================
  // MANUFACTURING — raw materials, consumption, requirements, finished goods
  // =========================================================
  async manufacturing(q: InventoryDashboardQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    const today = businessToday();
    const end = w.to < today ? w.to : today;
    const cmpEnd = w.compare ? (w.compare.to < today ? w.compare.to : today) : null;
    const grouping: Grouping = q.grouping ?? autoGrouping(w.from, w.to);
    const f = await this.base.filter(q);
    const s = scopeWhere(f, scope);
    const consumption = (from: string, to: string) =>
      this.dataSource.query(
        `SELECT DATE_FORMAT(m.movement_date, '%Y-%m-%d') d, m.product_id pid, m.source_id oid, SUM(${CONSUMED_QTY}) qty, SUM(${CONSUMED_VALUE}) v
           FROM stock_movements m ${MOVEMENT_JOINS}
          WHERE m.movement_date BETWEEN ? AND ? AND ${CONSUMPTION_ROW}${s.sql}
          GROUP BY d, pid, oid`,
        [from, to, ...s.params],
      ) as Promise<Row[]>;
    // Branch scope of an order: its own branch (falls back to its warehouse's).
    const ob = branchWhere('COALESCE(mo.branch_id, ow.branch_id)', f.branchId, scope);
    const reqParams: unknown[] = [...ob.params];
    const reqProduct = productWhere(f, 'p', reqParams);
    const [stock, cur, prev, requirements, orders, units] = await Promise.all([
      this.dataSource.query(
        `SELECT ws.product_id pid, p.product_type type, p.unit_id unitId,
                SUM(ws.quantity) q, SUM(ws.reserved_quantity) r, SUM(ws.quantity * ws.avg_cost) v,
                SUM(ws.mto_quantity) mq, SUM(ws.mto_value) mv
           FROM warehouse_stock ws JOIN warehouses w ON w.id = ws.warehouse_id JOIN products p ON p.id = ws.product_id
          WHERE ${STOCK_PRODUCT} AND p.deleted_at IS NULL AND p.product_type IN ('raw_material', 'semi_finished', 'finished_product')${s.sql}
          GROUP BY pid, type, unitId`,
        s.params,
      ) as Promise<Row[]>,
      end >= w.from ? consumption(w.from, end) : Promise.resolve([] as Row[]),
      w.compare && cmpEnd && cmpEnd >= w.compare.from ? consumption(w.compare.from, cmpEnd) : Promise.resolve(null),
      // What open orders still need: their component lines (issued only at produce).
      this.dataSource.query(
        `SELECT c.component_product_id pid, SUM(c.quantity) need, SUM(GREATEST(c.reserved_quantity, 0)) reserved, COUNT(DISTINCT mo.id) orders
           FROM manufacturing_order_components c
           JOIN manufacturing_orders mo ON mo.id = c.manufacturing_order_id AND mo.deleted_at IS NULL
           LEFT JOIN warehouses ow ON ow.id = mo.warehouse_id
           JOIN products p ON p.id = c.component_product_id
          WHERE c.deleted_at IS NULL AND ${OPEN_ORDER}${ob.sql}${reqProduct}
          GROUP BY pid`,
        reqParams,
      ) as Promise<Row[]>,
      this.dataSource.query(
        `SELECT mo.id, mo.order_number num, mo.status, DATE_FORMAT(mo.order_date, '%Y-%m-%d') orderDate,
                DATE_FORMAT(mo.delivery_date, '%Y-%m-%d') deliveryDate, mo.product_id pid, mo.product_name productName,
                mo.customer_name customer, mo.quantity, mo.estimated_cost est,
                (SELECT COUNT(*) FROM manufacturing_order_components c WHERE c.manufacturing_order_id = mo.id AND c.deleted_at IS NULL) lineCount
           FROM manufacturing_orders mo LEFT JOIN warehouses ow ON ow.id = mo.warehouse_id
          WHERE mo.deleted_at IS NULL AND ${OPEN_ORDER}${ob.sql}
          ORDER BY mo.delivery_date IS NULL, mo.delivery_date, mo.order_date`,
        ob.params,
      ) as Promise<Row[]>,
      this.base.units(),
    ]);

    // Stock per product.
    const onHand = new Map(stock.map((r) => [String(r.pid), r]));
    const unitOf = (id: unknown) => this.base.unitOut(units.get(String(id ?? '')) ?? { id: str(id), name: null, nameEn: null });

    // Consumption totals, per product, per order, per bucket.
    const consumedBy = new Map<string, { qty: number; value: number }>();
    const byOrder = new Map<string, number>();
    const keys = end >= w.from ? groupKeys(w.from, w.to, grouping) : [];
    const trend = new Map(keys.map((k) => [k, 0]));
    let consumedValue = 0;
    for (const r of cur) {
      const pid = String(r.pid);
      const e = consumedBy.get(pid) ?? { qty: 0, value: 0 };
      e.qty += num(r.qty);
      e.value += num(r.v);
      consumedBy.set(pid, e);
      byOrder.set(String(r.oid), (byOrder.get(String(r.oid)) ?? 0) + num(r.v));
      const k = groupKey(String(r.d), grouping);
      if (trend.has(k)) trend.set(k, trend.get(k)! + num(r.v));
      consumedValue += num(r.v);
    }
    const prevConsumed = prev ? prev.reduce((t, r) => t + num(r.v), 0) : null;

    // Raw materials (and semi-finished): stock, consumption, open-order needs, shortage.
    const need = new Map(requirements.map((r) => [String(r.pid), r]));
    const rawIds = new Set<string>([
      ...stock.filter((r) => r.type !== 'finished_product').map((r) => String(r.pid)),
      ...consumedBy.keys(),
      ...need.keys(),
    ]);
    const names = await this.analysis.productNames([...rawIds, ...stock.map((r) => String(r.pid))]);
    let shortages = 0;
    let shortageValue = 0;
    const rawMaterials = [...rawIds]
      .filter((pid) => (names.get(pid)?.type ?? onHand.get(pid)?.type) !== 'finished_product' || need.has(pid))
      .map((pid) => {
        const s0 = onHand.get(pid);
        const n = names.get(pid);
        const q0 = num(s0?.q);
        const value = num(s0?.v);
        const reserved = Math.max(0, num(s0?.r));
        const req = need.get(pid);
        const required = num(req?.need);
        // Stock free for the open orders: on hand less reservations held for anything else.
        const freeForOrders = q0 - Math.max(0, reserved - num(req?.reserved));
        const shortage = required > QTY_EPS ? Math.max(0, required - freeForOrders) : 0;
        const avgCost = Math.abs(q0) > QTY_EPS ? value / q0 : 0;
        if (shortage > QTY_EPS) {
          shortages++;
          shortageValue += shortage * avgCost;
        }
        const c = consumedBy.get(pid);
        return {
          productId: pid,
          code: n?.code ?? null,
          name: n?.name ?? null,
          nameEn: n?.nameEn ?? null,
          type: n?.type ?? str(s0?.type),
          ...unitOf(n?.unitId ?? s0?.unitId),
          onHand: round3(q0),
          reserved: round3(reserved),
          available: round3(q0 - reserved),
          value: round2(value),
          consumedQuantity: round3(c?.qty ?? 0),
          consumedValue: round2(c?.value ?? 0),
          required: round3(required),
          openOrders: num(req?.orders),
          shortage: round3(shortage),
          shortageValue: round2(shortage * avgCost),
        };
      })
      .filter((r) => Math.abs(r.onHand) > QTY_EPS || Math.abs(r.consumedValue) >= EPS || r.required > QTY_EPS)
      .sort((a, b) => b.shortage - a.shortage || b.consumedValue - a.consumedValue || b.value - a.value);

    // Finished goods: regular stock and made-to-order units held for customers.
    const finished = stock
      .filter((r) => r.type === 'finished_product' && (Math.abs(num(r.q)) > QTY_EPS || num(r.mq) > QTY_EPS))
      .map((r) => {
        const pid = String(r.pid);
        const n = names.get(pid);
        return {
          productId: pid,
          code: n?.code ?? null,
          name: n?.name ?? null,
          nameEn: n?.nameEn ?? null,
          ...unitOf(r.unitId),
          quantity: round3(num(r.q)),
          value: round2(num(r.v)),
          reserved: round3(Math.max(0, num(r.r))),
          madeToOrderQuantity: round3(num(r.mq)),
          madeToOrderValue: round2(num(r.mv)),
        };
      })
      .sort((a, b) => b.value + b.madeToOrderValue - (a.value + a.madeToOrderValue));

    // Consumption by order (top 20 in the period).
    const orderIds = [...byOrder.keys()];
    const orderInfo = orderIds.length
      ? ((await this.dataSource.query(
          `SELECT id, order_number num, product_name productName, status FROM manufacturing_orders WHERE id IN (?)`,
          [orderIds],
        )) as Row[])
      : [];
    const info = new Map(orderInfo.map((r) => [String(r.id), r]));
    const consumptionByOrder = [...byOrder.entries()]
      .filter(([, v]) => Math.abs(v) >= EPS)
      .map(([id, v]) => ({ orderId: id, number: str(info.get(id)?.num), product: str(info.get(id)?.productName), status: str(info.get(id)?.status), value: round2(v) }))
      .sort((a, b) => b.value - a.value)
      .slice(0, 20);

    // Orders awaiting production, with whether their materials are covered.
    const short = new Set(rawMaterials.filter((r) => r.shortage > QTY_EPS).map((r) => r.productId));
    const shortOrders = orders.length
      ? new Set(
          (
            (await this.dataSource.query(
              `SELECT DISTINCT c.manufacturing_order_id id FROM manufacturing_order_components c
                WHERE c.deleted_at IS NULL AND c.manufacturing_order_id IN (?) AND c.component_product_id IN (?)`,
              [orders.map((o) => o.id), short.size ? [...short] : ['']],
            )) as Row[]
          ).map((r) => String(r.id)),
        )
      : new Set<string>();
    const awaiting = orders.map((o) => ({
      orderId: String(o.id),
      number: str(o.num),
      status: str(o.status),
      orderDate: str(o.orderDate),
      deliveryDate: str(o.deliveryDate),
      late: !!o.deliveryDate && String(o.deliveryDate) < today,
      productId: str(o.pid),
      product: str(o.productName),
      customer: str(o.customer),
      quantity: round3(num(o.quantity)),
      estimatedCost: o.est == null ? null : round2(num(o.est)),
      componentLines: num(o.lineCount),
      materialsShort: shortOrders.has(String(o.id)),
    }));

    const rawValue = rawMaterials.reduce((t, r) => t + r.value, 0);
    const finishedValue = finished.reduce((t, r) => t + r.value, 0);
    const mtoValue = finished.reduce((t, r) => t + r.madeToOrderValue, 0);
    return {
      period: { from: w.from, to: w.to },
      compare: w.compare,
      grouping,
      kpis: {
        rawValue: round2(rawValue),
        finishedValue: round2(finishedValue),
        madeToOrderValue: round2(mtoValue),
        consumed: compareValues(round2(consumedValue), prevConsumed == null ? null : round2(prevConsumed)),
        openOrders: awaiting.length,
        ordersShort: awaiting.filter((a) => a.materialsShort).length,
        shortages,
        shortageValue: round2(shortageValue),
      },
      consumptionTrend: keys.map((k) => ({ bucket: k, value: round2(trend.get(k) ?? 0) })),
      consumptionByOrder,
      rawMaterials: rawMaterials.slice(0, ROWS_MAX),
      finished: finished.slice(0, ROWS_MAX),
      awaiting,
    };
  }

  // =========================================================
  // ADJUSTMENTS — posted inventory adjustments (gains and losses)
  // =========================================================
  async adjustments(q: InventoryDashboardQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    const grouping: Grouping = q.grouping ?? autoGrouping(w.from, w.to);
    const f = await this.base.filter(q);
    const s = scopeWhere(f, scope);
    // Posted adjustments only (a reversed one is cancelled by its reversal and left out).
    const lines = (from: string, to: string) =>
      this.dataSource.query(
        `SELECT a.id aid, a.adjustment_number num, DATE_FORMAT(a.adjustment_date, '%Y-%m-%d') d, a.warehouse_id wid, w.name warehouse,
                a.notes, i.product_id pid, p.unit_id unitId, i.adjustment_type kind, i.quantity qty, i.unit_cost cost, i.line_value v
           FROM inventory_adjustment_items i
           JOIN inventory_adjustments a ON a.id = i.inventory_adjustment_id AND a.deleted_at IS NULL
           JOIN warehouses w ON w.id = a.warehouse_id JOIN products p ON p.id = i.product_id
          WHERE i.deleted_at IS NULL AND a.status = 'posted' AND a.adjustment_date BETWEEN ? AND ?${s.sql}`,
        [from, to, ...s.params],
      ) as Promise<Row[]>;
    const [rows, prev, units] = await Promise.all([
      lines(w.from, w.to),
      w.compare ? lines(w.compare.from, w.compare.to) : Promise.resolve(null),
      this.base.units(),
    ]);
    const totals = (rs: Row[]) => {
      let gain = 0;
      let loss = 0;
      const docs = new Set<string>();
      for (const r of rs) {
        docs.add(String(r.aid));
        if (r.kind === 'increase') gain += Math.abs(num(r.v));
        else loss += Math.abs(num(r.v));
      }
      return { gain, loss, net: gain - loss, docs: docs.size, lines: rs.length };
    };
    const cur = totals(rows);
    const p = prev ? totals(prev) : null;

    const keys = groupKeys(w.from, w.to, grouping);
    const trend = new Map(keys.map((k) => [k, { gain: 0, loss: 0 }]));
    const byWh = new Map<string, { name: string | null; gain: number; loss: number; docs: Set<string> }>();
    const byProduct = new Map<string, { gain: number; loss: number; inQty: number; outQty: number; unitId: string | null }>();
    for (const r of rows) {
      const v = Math.abs(num(r.v));
      const gain = r.kind === 'increase';
      const b = trend.get(groupKey(String(r.d), grouping));
      if (b) b[gain ? 'gain' : 'loss'] += v;
      const wh = byWh.get(String(r.wid)) ?? { name: str(r.warehouse), gain: 0, loss: 0, docs: new Set<string>() };
      wh[gain ? 'gain' : 'loss'] += v;
      wh.docs.add(String(r.aid));
      byWh.set(String(r.wid), wh);
      const pr = byProduct.get(String(r.pid)) ?? { gain: 0, loss: 0, inQty: 0, outQty: 0, unitId: str(r.unitId) };
      pr[gain ? 'gain' : 'loss'] += v;
      pr[gain ? 'inQty' : 'outQty'] += num(r.qty);
      byProduct.set(String(r.pid), pr);
    }
    const names = await this.analysis.productNames([...byProduct.keys()]);
    const unitOf = (id: string | null) => this.base.unitOut(units.get(id ?? '') ?? { id, name: null, nameEn: null });
    return {
      period: { from: w.from, to: w.to },
      compare: w.compare,
      grouping,
      kpis: {
        gain: compareValues(round2(cur.gain), p ? round2(p.gain) : null),
        loss: compareValues(round2(cur.loss), p ? round2(p.loss) : null),
        net: compareValues(round2(cur.net), p ? round2(p.net) : null),
        documents: compareValues(cur.docs, p ? p.docs : null),
        lines: cur.lines,
      },
      trend: keys.map((k) => {
        const b = trend.get(k)!;
        return { bucket: k, gain: round2(b.gain), loss: round2(b.loss), net: round2(b.gain - b.loss) };
      }),
      byWarehouse: [...byWh.entries()]
        .map(([id, e]) => ({ warehouseId: id, name: e.name, gain: round2(e.gain), loss: round2(e.loss), net: round2(e.gain - e.loss), documents: e.docs.size }))
        .sort((a, b) => b.gain + b.loss - (a.gain + a.loss)),
      byProduct: [...byProduct.entries()]
        .map(([pid, e]) => {
          const n = names.get(pid);
          return {
            productId: pid,
            code: n?.code ?? null,
            name: n?.name ?? null,
            nameEn: n?.nameEn ?? null,
            ...unitOf(n?.unitId ?? e.unitId),
            increaseQuantity: round3(e.inQty),
            decreaseQuantity: round3(e.outQty),
            gain: round2(e.gain),
            loss: round2(e.loss),
            net: round2(e.gain - e.loss),
          };
        })
        .sort((a, b) => b.gain + b.loss - (a.gain + a.loss))
        .slice(0, ROWS_MAX),
      lines: rows
        .map((r) => {
          const n = names.get(String(r.pid));
          return {
            adjustmentId: String(r.aid),
            number: str(r.num),
            date: str(r.d),
            warehouseId: String(r.wid),
            warehouse: str(r.warehouse),
            productId: String(r.pid),
            code: n?.code ?? null,
            name: n?.name ?? null,
            nameEn: n?.nameEn ?? null,
            ...unitOf(n?.unitId ?? str(r.unitId)),
            kind: r.kind === 'increase' ? ('increase' as const) : ('decrease' as const),
            quantity: round3(num(r.qty)),
            unitCost: round2(num(r.cost)),
            value: round2(Math.abs(num(r.v))),
            notes: str(r.notes),
          };
        })
        .sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '') || (b.number ?? '').localeCompare(a.number ?? ''))
        .slice(0, ROWS_MAX),
    };
  }
}
