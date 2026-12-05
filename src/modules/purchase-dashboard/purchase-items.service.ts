import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { BranchScope } from '../../common/utils/branch-scope.util';
import { FinancialCenterLedgerService } from '../financial-center/financial-center-ledger.service';
import { shiftIso } from '../financial-center/financial-center-math';
import { Grouping, autoGrouping, groupKey, groupKeys } from '../sales-dashboard/sales-dashboard-math';
import { PurchaseDashboardQueryDto } from './dto/purchase-dashboard-query.dto';
import { EPS, PriceLine, compareValues, last12Months, pct, priceChange, round2 } from './purchase-dashboard-math';
import { LINE_KEY, POSTED_PURCHASE, POSTED_PURCHASE_RETURN, RETURN_LINE_KEY, branchWhere, num } from './purchase-dashboard-sql';

type Window = { from: string; to: string };

/** Rows of the product table (by value); price history is read for these only. */
const PRODUCT_ROWS = 100;
/** How far back the last / previous purchase price is looked for. */
const PRICE_LOOKBACK_DAYS = 730;

interface ItemAgg {
  key: string;
  productId: string | null;
  unitId: string | null;
  unitName: string | null;
  name: string;
  code: string | null;
  categoryId: string | null;
  quantity: number;
  value: number;
  invoices: number;
  suppliers: number;
  returnedQty: number;
  returnedValue: number;
}

/**
 * Product & material and purchase-return sections of the purchase dashboard.
 * Line values are before VAT, after line discounts (net_before_tax) — they add
 * up to the invoices' taxable amount, so these figures reconcile with gross
 * purchases. Quantities are only ever added up within ONE product in ONE unit:
 * a product bought in two units appears as two rows.
 */
@Injectable()
export class PurchaseItemsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly ledger: FinancialCenterLedgerService,
  ) {}

  // =========================================================
  // PRODUCTS & MATERIALS
  // =========================================================
  async products(q: PurchaseDashboardQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    const [items, categories] = await Promise.all([this.itemAggregates(w, q.branchId, scope), this.categoryValues(w, q.branchId, scope)]);
    const totalValue = items.reduce((s, r) => s + r.value, 0);
    const rows = [...items].sort((a, b) => b.value - a.value).slice(0, PRODUCT_ROWS);

    // Last / previous price of each listed product+unit, from its purchase history up to the period end.
    const history = await this.priceHistory(rows, w.to, q.branchId, scope);
    const catNames = await this.categoryNames([...new Set([...rows.map((r) => r.categoryId), ...categories.map((c) => c.categoryId)].filter((x): x is string => !!x))]);
    const meta = await this.productMeta(rows.map((r) => r.productId).filter((x): x is string => !!x));

    const table = rows.map((r) => {
      const price = priceChange(history.get(`${r.key}|${r.unitId ?? ''}`) ?? []);
      return {
        key: `${r.key}|${r.unitId ?? ''}`,
        productId: r.productId,
        isDirect: !r.productId,
        code: meta.get(r.productId ?? '')?.code ?? r.code,
        name: meta.get(r.productId ?? '')?.name ?? r.name,
        nameEn: meta.get(r.productId ?? '')?.nameEn ?? null,
        productType: meta.get(r.productId ?? '')?.type ?? null,
        categoryId: r.categoryId,
        categoryName: r.categoryId ? catNames.get(r.categoryId)?.name ?? '—' : null,
        categoryNameEn: r.categoryId ? catNames.get(r.categoryId)?.nameEn ?? null : null,
        unitName: r.unitName,
        quantity: round2(r.quantity),
        value: round2(r.value),
        averagePrice: r.quantity > EPS ? round2(r.value / r.quantity) : null,
        lastPrice: price.last,
        lastPriceDate: price.lastDate,
        previousPrice: price.previous,
        previousPriceDate: price.previousDate,
        priceChangePct: price.changePct,
        invoices: r.invoices,
        suppliers: r.suppliers,
        returnedQty: round2(r.returnedQty),
        returnedValue: round2(r.returnedValue),
        sharePct: pct(r.value, totalValue),
      };
    });

    // The focused product: the requested one, else the top product by value.
    const focusRow = (q.productId ? table.find((t) => t.productId === q.productId) : null) ?? table.find((t) => t.productId) ?? null;
    const focusId = q.productId ?? focusRow?.productId ?? null;
    const focus = focusId ? await this.focus(focusId, w.to, q.branchId, scope) : null;

    return {
      period: { from: w.from, to: w.to },
      compare: w.compare,
      summary: {
        /** Σ line values = gross purchases (before VAT, after line discounts). */
        value: round2(totalValue),
        items: items.length,
        products: new Set(items.filter((i) => i.productId).map((i) => i.productId)).size,
        directValue: round2(items.filter((i) => !i.productId).reduce((s, i) => s + i.value, 0)),
        priceIncreases: table.filter((t) => (t.priceChangePct ?? 0) > EPS).length,
        priceDecreases: table.filter((t) => (t.priceChangePct ?? 0) < -EPS).length,
      },
      categories: categories.map((c) => ({
        ...c,
        name: c.categoryId ? catNames.get(c.categoryId)?.name ?? '—' : 'بدون تصنيف',
        nameEn: c.categoryId ? catNames.get(c.categoryId)?.nameEn ?? null : null,
        sharePct: pct(c.value, totalValue),
      })),
      rows: table,
      totalRows: items.length,
      topByQuantity: [...table].sort((a, b) => b.quantity - a.quantity).slice(0, 10).map((t) => ({ key: t.key, name: t.name, nameEn: t.nameEn, unitName: t.unitName, quantity: t.quantity, value: t.value })),
      focus: focus && focusRow ? { ...focus, name: focusRow.name, nameEn: focusRow.nameEn } : focus,
    };
  }

  /** Purchased and returned quantity / value per (item, unit) in the window. */
  private async itemAggregates(w: Window, branchId: string | undefined, scope: BranchScope): Promise<ItemAgg[]> {
    const bi = branchWhere('pi.branch_id', branchId, scope);
    const br = branchWhere('pr.branch_id', branchId, scope);
    const [inv, ret]: [
      { k: string; pid: string | null; uid: string | null; un: string | null; nm: string | null; code: string | null; cat: string | null; qty: string; val: string; n: string; s: string }[],
      { k: string; uid: string | null; qty: string; val: string }[],
    ] = await Promise.all([
      this.dataSource.query(
        `SELECT ${LINE_KEY('ii')} k, MAX(ii.product_id) pid, ii.unit_id uid, MAX(ii.unit_name) un,
                MAX(COALESCE(ii.direct_description, ii.product_name)) nm, MAX(ii.product_code) code, MAX(p.category_id) cat,
                SUM(ii.quantity) qty, SUM(ii.net_before_tax) val, COUNT(DISTINCT pi.id) n, COUNT(DISTINCT pi.supplier_id) s
           FROM purchase_invoice_items ii JOIN purchase_invoices pi ON pi.id = ii.purchase_invoice_id
           LEFT JOIN products p ON p.id = ii.product_id
          WHERE ii.deleted_at IS NULL AND ${POSTED_PURCHASE} AND pi.invoice_date BETWEEN ? AND ?${bi.sql}
          GROUP BY k, ii.unit_id`,
        [w.from, w.to, ...bi.params],
      ),
      this.dataSource.query(
        `SELECT ${RETURN_LINE_KEY} k, ri.unit_id uid, SUM(ri.quantity) qty, SUM(ri.net_before_tax) val
           FROM purchase_return_items ri JOIN purchase_returns pr ON pr.id = ri.purchase_return_id
           LEFT JOIN purchase_invoice_items ii ON ii.id = ri.purchase_invoice_item_id
          WHERE ri.deleted_at IS NULL AND ${POSTED_PURCHASE_RETURN} AND pr.return_date BETWEEN ? AND ?${br.sql}
          GROUP BY k, ri.unit_id`,
        [w.from, w.to, ...br.params],
      ),
    ]);
    const map = new Map<string, ItemAgg>();
    for (const r of inv) {
      map.set(`${r.k}|${r.uid ?? ''}`, {
        key: r.k,
        productId: r.pid,
        unitId: r.uid,
        unitName: r.un,
        name: r.nm ?? '—',
        code: r.code,
        categoryId: r.cat,
        quantity: num(r.qty),
        value: num(r.val),
        invoices: num(r.n),
        suppliers: num(r.s),
        returnedQty: 0,
        returnedValue: 0,
      });
    }
    for (const r of ret) {
      const e = map.get(`${r.k}|${r.uid ?? ''}`);
      // A return of an item bought before the period: shown in the returns section, not as a purchase row.
      if (!e) continue;
      e.returnedQty += num(r.qty);
      e.returnedValue += num(r.val);
    }
    return [...map.values()];
  }

  /** Gross line value per category in the window and the comparison window. */
  private async categoryValues(w: ReturnType<FinancialCenterLedgerService['window']>, branchId: string | undefined, scope: BranchScope) {
    const run = async (win: Window) => {
      const bi = branchWhere('pi.branch_id', branchId, scope);
      const rows: { c: string | null; val: string; n: string }[] = await this.dataSource.query(
        `SELECT p.category_id c, SUM(ii.net_before_tax) val, COUNT(DISTINCT ${LINE_KEY('ii')}) n
           FROM purchase_invoice_items ii JOIN purchase_invoices pi ON pi.id = ii.purchase_invoice_id
           LEFT JOIN products p ON p.id = ii.product_id
          WHERE ii.deleted_at IS NULL AND ${POSTED_PURCHASE} AND pi.invoice_date BETWEEN ? AND ?${bi.sql}
          GROUP BY p.category_id`,
        [win.from, win.to, ...bi.params],
      );
      return new Map(rows.map((r) => [r.c ?? '', { value: num(r.val), items: num(r.n) }]));
    };
    const [cur, prev] = await Promise.all([run(w), w.compare ? run(w.compare) : Promise.resolve(null)]);
    const ids = [...new Set([...cur.keys(), ...(prev?.keys() ?? [])])];
    return ids
      .map((id) => {
        const value = round2(cur.get(id)?.value ?? 0);
        const p = prev ? round2(prev.get(id)?.value ?? 0) : null;
        return { categoryId: id || null, value, items: cur.get(id)?.items ?? 0, previousValue: p, changePct: p == null ? null : compareValues(value, p).changePct };
      })
      .filter((c) => c.value > EPS || (c.previousValue ?? 0) > EPS)
      .sort((a, b) => b.value - a.value);
  }

  /** Posted purchase lines of the given (item, unit) pairs, for their last / previous price. */
  private async priceHistory(rows: ItemAgg[], asOf: string, branchId: string | undefined, scope: BranchScope): Promise<Map<string, PriceLine[]>> {
    const out = new Map<string, PriceLine[]>();
    if (!rows.length) return out;
    const b = branchWhere('pi.branch_id', branchId, scope);
    const productIds = [...new Set(rows.map((r) => r.productId).filter((x): x is string => !!x))];
    const directKeys = [...new Set(rows.filter((r) => !r.productId).map((r) => r.key))];
    const cond: string[] = [];
    const params: unknown[] = [shiftIso(asOf, -PRICE_LOOKBACK_DAYS), asOf];
    if (productIds.length) {
      cond.push('ii.product_id IN (?)');
      params.push(productIds);
    }
    if (directKeys.length) {
      cond.push(`(ii.product_id IS NULL AND ${LINE_KEY('ii')} IN (?))`);
      params.push(directKeys);
    }
    const lines: { k: string; uid: string | null; inv: string; d: string; qty: string; val: string }[] = await this.dataSource.query(
      `SELECT ${LINE_KEY('ii')} k, ii.unit_id uid, COALESCE(pi.invoice_number, pi.id) inv, DATE_FORMAT(pi.invoice_date,'%Y-%m-%d') d, ii.quantity qty, ii.net_before_tax val
         FROM purchase_invoice_items ii JOIN purchase_invoices pi ON pi.id = ii.purchase_invoice_id
        WHERE ii.deleted_at IS NULL AND ${POSTED_PURCHASE} AND pi.invoice_date BETWEEN ? AND ? AND (${cond.join(' OR ')})${b.sql}`,
      [...params, ...b.params],
    );
    for (const l of lines) {
      if (num(l.qty) <= EPS) continue;
      const key = `${l.k}|${l.uid ?? ''}`;
      const list = out.get(key) ?? [];
      list.push({ invoiceId: l.inv, date: l.d, unitPrice: num(l.val) / num(l.qty) });
      out.set(key, list);
    }
    return out;
  }

  /**
   * One product in depth over the 12 months to the period end: its monthly
   * average price (per unit — one series per unit) and the suppliers it was
   * bought from, with each supplier's average and last price.
   */
  private async focus(productId: string, asOf: string, branchId: string | undefined, scope: BranchScope) {
    const months = last12Months(asOf);
    const b = branchWhere('pi.branch_id', branchId, scope);
    const lines: { sid: string; sname: string | null; sname_en: string | null; uid: string | null; un: string | null; inv: string; d: string; qty: string; val: string }[] =
      await this.dataSource.query(
        `SELECT pi.supplier_id sid, s.name sname, s.name_en sname_en, ii.unit_id uid, ii.unit_name un, COALESCE(pi.invoice_number, pi.id) inv,
                DATE_FORMAT(pi.invoice_date,'%Y-%m-%d') d, ii.quantity qty, ii.net_before_tax val
           FROM purchase_invoice_items ii JOIN purchase_invoices pi ON pi.id = ii.purchase_invoice_id
           LEFT JOIN suppliers s ON s.id = pi.supplier_id
          WHERE ii.deleted_at IS NULL AND ${POSTED_PURCHASE} AND ii.product_id = ? AND pi.invoice_date BETWEEN ? AND ?${b.sql}`,
        [productId, `${months[0]}-01`, asOf, ...b.params],
      );
    // The unit with the most value: prices of different units are never mixed.
    const byUnit = new Map<string, number>();
    for (const l of lines) byUnit.set(l.uid ?? '', (byUnit.get(l.uid ?? '') ?? 0) + num(l.val));
    const unit = [...byUnit.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    const used = lines.filter((l) => (l.uid ?? '') === unit && num(l.qty) > EPS);
    const unitName = used[0]?.un ?? null;

    const perMonth = new Map<string, { qty: number; val: number }>();
    for (const l of used) {
      const m = l.d.slice(0, 7);
      const e = perMonth.get(m) ?? { qty: 0, val: 0 };
      e.qty += num(l.qty);
      e.val += num(l.val);
      perMonth.set(m, e);
    }
    const bySupplier = new Map<string, { name: string; nameEn: string | null; qty: number; val: number; lines: PriceLine[]; invoices: Set<string> }>();
    for (const l of used) {
      const e = bySupplier.get(l.sid) ?? { name: l.sname ?? '—', nameEn: l.sname_en, qty: 0, val: 0, lines: [], invoices: new Set<string>() };
      e.qty += num(l.qty);
      e.val += num(l.val);
      e.lines.push({ invoiceId: l.inv, date: l.d, unitPrice: num(l.val) / num(l.qty) });
      e.invoices.add(l.inv);
      bySupplier.set(l.sid, e);
    }
    return {
      productId,
      unitName,
      otherUnits: byUnit.size > 1 ? byUnit.size - 1 : 0,
      priceTrend: months.map((m) => {
        const e = perMonth.get(m);
        return { month: m, averagePrice: e && e.qty > EPS ? round2(e.val / e.qty) : null, quantity: round2(e?.qty ?? 0) };
      }),
      suppliers: [...bySupplier.entries()]
        .map(([id, e]) => {
          const p = priceChange(e.lines);
          return {
            supplierId: id,
            name: e.name,
            nameEn: e.nameEn,
            quantity: round2(e.qty),
            value: round2(e.val),
            invoices: e.invoices.size,
            averagePrice: e.qty > EPS ? round2(e.val / e.qty) : null,
            lastPrice: p.last,
            lastDate: p.lastDate,
          };
        })
        .sort((a, b) => (a.averagePrice ?? Infinity) - (b.averagePrice ?? Infinity)),
    };
  }

  // =========================================================
  // PURCHASE RETURNS
  // =========================================================
  async returns(q: PurchaseDashboardQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    const grouping: Grouping = q.grouping ?? autoGrouping(w.from, w.to);
    const [cur, prev, lines] = await Promise.all([
      this.returnFigures(w, q.branchId, scope),
      w.compare ? this.returnFigures(w.compare, q.branchId, scope) : Promise.resolve(null),
      this.returnLines(w, q.branchId, scope),
    ]);

    // Trend: returns per bucket, the comparison aligned bucket by bucket.
    const fold = (win: Window, days: { d: string; n: string; val: string }[]) => {
      const keys = groupKeys(win.from, win.to, grouping);
      const m = new Map(keys.map((k) => [k, { value: 0, count: 0 }]));
      for (const r of days) {
        const e = m.get(groupKey(r.d, grouping));
        if (e) {
          e.value += num(r.val);
          e.count += num(r.n);
        }
      }
      return keys.map((k) => ({ bucket: k, value: round2(m.get(k)!.value), count: m.get(k)!.count }));
    };
    const trendCur = fold(w, cur.days);
    const trendPrev = w.compare && prev ? fold(w.compare, prev.days) : null;

    const [suppliers, categories, products] = [cur.bySupplier, cur.byCategory, cur.byProduct];
    const supplierIds = suppliers.map((s) => s.id);
    const catIds = categories.map((c) => c.id).filter((x): x is string => !!x);
    const [sMeta, cNames] = await Promise.all([this.supplierNames(supplierIds), this.categoryNames(catIds)]);
    const total = cur.value;
    const top = products[0] ?? null;

    return {
      period: { from: w.from, to: w.to },
      compare: w.compare,
      grouping,
      summary: {
        value: compareValues(cur.value, prev?.value ?? null),
        count: compareValues(cur.count, prev?.count ?? null),
        /** Returns ÷ gross purchases of the same period (before VAT). */
        returnRate: cur.rate == null ? { value: null, previous: prev?.rate ?? null, difference: null, changePct: null } : compareValues(cur.rate, prev?.rate ?? null),
        grossPurchases: cur.gross,
        suppliers: suppliers.length,
        mostReturned: top ? { name: top.name, unitName: top.unitName, quantity: top.quantity, value: top.value } : null,
        /** Returns with notes (the system has no return-reason field; notes are shown instead). */
        withNotes: lines.withNotes,
      },
      trend: trendCur.map((t, i) => ({ ...t, previousValue: trendPrev ? trendPrev[i]?.value ?? null : null, previousBucket: trendPrev?.[i]?.bucket ?? null })),
      bySupplier: suppliers.map((s) => ({ supplierId: s.id, name: sMeta.get(s.id)?.name ?? '—', nameEn: sMeta.get(s.id)?.nameEn ?? null, value: s.value, count: s.count, sharePct: pct(s.value, total) })),
      byProduct: products.slice(0, 10).map((p) => ({ ...p, sharePct: pct(p.value, total) })),
      byCategory: categories.map((c) => ({
        categoryId: c.id,
        name: c.id ? cNames.get(c.id)?.name ?? '—' : 'بدون تصنيف',
        nameEn: c.id ? cNames.get(c.id)?.nameEn ?? null : null,
        value: c.value,
        sharePct: pct(c.value, total),
      })),
      lines: lines.rows,
      totalLines: lines.total,
    };
  }

  private async returnFigures(win: Window, branchId: string | undefined, scope: BranchScope) {
    const br = branchWhere('pr.branch_id', branchId, scope);
    const bi = branchWhere('pi.branch_id', branchId, scope);
    const lineFrom = `FROM purchase_return_items ri JOIN purchase_returns pr ON pr.id = ri.purchase_return_id
           LEFT JOIN purchase_invoice_items ii ON ii.id = ri.purchase_invoice_item_id
           LEFT JOIN products p ON p.id = ri.product_id
          WHERE ri.deleted_at IS NULL AND ${POSTED_PURCHASE_RETURN} AND pr.return_date BETWEEN ? AND ?${br.sql}`;
    const [days, gross, bySupplier, byCategory, byProduct]: [
      { d: string; n: string; val: string }[],
      { g: string }[],
      { id: string; n: string; val: string }[],
      { id: string | null; val: string }[],
      { k: string; pid: string | null; nm: string | null; nm_en: string | null; un: string | null; qty: string; val: string; n: string }[],
    ] = await Promise.all([
      this.dataSource.query(
        `SELECT DATE_FORMAT(pr.return_date,'%Y-%m-%d') d, COUNT(*) n, SUM(pr.taxable_amount) val FROM purchase_returns pr
          WHERE ${POSTED_PURCHASE_RETURN} AND pr.return_date BETWEEN ? AND ?${br.sql} GROUP BY d`,
        [win.from, win.to, ...br.params],
      ),
      this.dataSource.query(
        `SELECT COALESCE(SUM(pi.taxable_amount),0) g FROM purchase_invoices pi WHERE ${POSTED_PURCHASE} AND pi.invoice_date BETWEEN ? AND ?${bi.sql}`,
        [win.from, win.to, ...bi.params],
      ),
      this.dataSource.query(
        `SELECT pr.supplier_id id, COUNT(*) n, SUM(pr.taxable_amount) val FROM purchase_returns pr
          WHERE ${POSTED_PURCHASE_RETURN} AND pr.return_date BETWEEN ? AND ?${br.sql} GROUP BY pr.supplier_id ORDER BY val DESC`,
        [win.from, win.to, ...br.params],
      ),
      this.dataSource.query(`SELECT p.category_id id, SUM(ri.net_before_tax) val ${lineFrom} GROUP BY p.category_id ORDER BY val DESC`, [win.from, win.to, ...br.params]),
      this.dataSource.query(
        `SELECT ${RETURN_LINE_KEY} k, MAX(ri.product_id) pid, MAX(COALESCE(p.name, ii.direct_description, ri.product_name)) nm, MAX(p.name_en) nm_en,
                MAX(ri.unit_name) un, SUM(ri.quantity) qty, SUM(ri.net_before_tax) val, COUNT(DISTINCT pr.id) n
           ${lineFrom} GROUP BY k, ri.unit_id ORDER BY val DESC`,
        [win.from, win.to, ...br.params],
      ),
    ]);
    const value = round2(days.reduce((s, r) => s + num(r.val), 0));
    const g = round2(num(gross[0]?.g));
    return {
      value,
      count: days.reduce((s, r) => s + num(r.n), 0),
      gross: g,
      rate: pct(value, g),
      days,
      bySupplier: bySupplier.map((r) => ({ id: r.id, count: num(r.n), value: round2(num(r.val)) })),
      byCategory: byCategory.map((r) => ({ id: r.id, value: round2(num(r.val)) })),
      byProduct: byProduct.map((r) => ({ productId: r.pid, name: r.nm ?? '—', nameEn: r.nm_en, unitName: r.un, quantity: round2(num(r.qty)), value: round2(num(r.val)), returns: num(r.n) })),
    };
  }

  /** Return lines of the window (latest first, up to 500) for the returns table. */
  private async returnLines(win: Window, branchId: string | undefined, scope: BranchScope) {
    const br = branchWhere('pr.branch_id', branchId, scope);
    const where = `ri.deleted_at IS NULL AND ${POSTED_PURCHASE_RETURN} AND pr.return_date BETWEEN ? AND ?${br.sql}`;
    const from = `FROM purchase_return_items ri JOIN purchase_returns pr ON pr.id = ri.purchase_return_id
      LEFT JOIN purchase_invoice_items ii ON ii.id = ri.purchase_invoice_item_id
      LEFT JOIN products p ON p.id = ri.product_id
      LEFT JOIN suppliers s ON s.id = pr.supplier_id
      LEFT JOIN purchase_invoices pi ON pi.id = pr.purchase_invoice_id`;
    const [count, notes, rows]: [
      { n: string }[],
      { n: string }[],
      { rid: string; rnum: string | null; d: string; sid: string; sname: string | null; sname_en: string | null; iid: string | null; inum: string | null; pid: string | null; nm: string | null; nm_en: string | null; un: string | null; qty: string; val: string; notes: string | null }[],
    ] = await Promise.all([
      this.dataSource.query(`SELECT COUNT(*) n ${from} WHERE ${where}`, [win.from, win.to, ...br.params]),
      this.dataSource.query(
        `SELECT COUNT(*) n FROM purchase_returns pr WHERE ${POSTED_PURCHASE_RETURN} AND pr.return_date BETWEEN ? AND ?${br.sql} AND TRIM(COALESCE(pr.notes,'')) <> ''`,
        [win.from, win.to, ...br.params],
      ),
      this.dataSource.query(
        `SELECT pr.id rid, pr.return_number rnum, DATE_FORMAT(pr.return_date,'%Y-%m-%d') d, pr.supplier_id sid, s.name sname, s.name_en sname_en,
                pr.purchase_invoice_id iid, COALESCE(pi.invoice_number, pr.invoice_number) inum, ri.product_id pid,
                COALESCE(p.name, ii.direct_description, ri.product_name) nm, p.name_en nm_en, ri.unit_name un,
                ri.quantity qty, ri.net_before_tax val, pr.notes
           ${from} WHERE ${where}
          ORDER BY pr.return_date DESC, pr.created_at DESC, ri.line_number LIMIT 500`,
        [win.from, win.to, ...br.params],
      ),
    ]);
    return {
      total: num(count[0]?.n),
      withNotes: num(notes[0]?.n),
      rows: rows.map((r) => ({
        returnId: r.rid,
        returnNumber: r.rnum,
        returnDate: r.d,
        supplierId: r.sid,
        supplierName: r.sname ?? '—',
        supplierNameEn: r.sname_en,
        invoiceId: r.iid,
        invoiceNumber: r.inum,
        productId: r.pid,
        productName: r.nm ?? '—',
        productNameEn: r.nm_en,
        unitName: r.un,
        quantity: round2(num(r.qty)),
        value: round2(num(r.val)),
        notes: r.notes?.trim() || null,
      })),
    };
  }

  // =========================================================
  // HELPERS
  // =========================================================
  private async categoryNames(ids: string[]): Promise<Map<string, { name: string; nameEn: string | null }>> {
    if (!ids.length) return new Map();
    const rows: { id: string; name: string; name_en: string | null }[] = await this.dataSource.query(`SELECT id, name, name_en FROM product_categories WHERE id IN (?)`, [ids]);
    return new Map(rows.map((r) => [r.id, { name: r.name, nameEn: r.name_en }]));
  }

  private async productMeta(ids: string[]): Promise<Map<string, { name: string; nameEn: string | null; code: string | null; type: string | null }>> {
    if (!ids.length) return new Map();
    const rows: { id: string; name: string; name_en: string | null; code: string | null; t: string | null }[] = await this.dataSource.query(
      `SELECT id, name, name_en, code, product_type t FROM products WHERE id IN (?)`,
      [ids],
    );
    return new Map(rows.map((r) => [r.id, { name: r.name, nameEn: r.name_en, code: r.code, type: r.t }]));
  }

  private async supplierNames(ids: string[]): Promise<Map<string, { name: string; nameEn: string | null }>> {
    if (!ids.length) return new Map();
    const rows: { id: string; name: string; name_en: string | null }[] = await this.dataSource.query(`SELECT id, name, name_en FROM suppliers WHERE id IN (?)`, [ids]);
    return new Map(rows.map((r) => [r.id, { name: r.name, nameEn: r.name_en }]));
  }
}
