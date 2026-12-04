import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { NotificationService } from '../notification.service';
import { NotificationSeverity, NotificationType } from '../notification.enum';

/** ERP pages the notifications open. */
const ERP = {
  salesInvoice: (id: string) => `/app/sales/invoices/${id}`,
  delivery: (id: string) => `/app/sales/deliveries/${id}`,
  salesReturn: (id: string) => `/app/sales/returns/${id}`,
  purchaseInvoice: (id: string) => `/app/purchases/invoices/${id}`,
  purchaseReturn: (id: string) => `/app/purchases/returns/${id}`,
  balances: '/app/inventory/balances',
};

const PAYMENT_LABELS: Record<string, string> = { cash: 'نقدي', credit: 'آجل' };

/** 12500.5 → "12,500.50" (clients show params as-is). */
function money(v: unknown): string {
  const n = Number(v) || 0;
  return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function qty(v: unknown): string {
  const n = Number(v) || 0;
  return n.toLocaleString('en-US', { maximumFractionDigits: 3 });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- raw SQL rows
type Row = Record<string, any>;

/**
 * Sales, purchases and stock-level notifications. Called by the controllers
 * AFTER the action committed; each method loads what it needs by id and is
 * fire-and-forget (never throws, never slows the response). Who receives each
 * one is the admin's rule («إعدادات الإشعارات») — out of the box, the admin.
 *
 * Texts are Arabic source keys with {placeholders}; params named `*Label` are
 * translated by the clients too.
 */
@Injectable()
export class SalesNotifications {
  private readonly logger = new Logger(SalesNotifications.name);

  constructor(
    private readonly notifications: NotificationService,
    private readonly dataSource: DataSource,
  ) {}

  private run(label: string, fn: () => Promise<void>): void {
    void fn().catch((err: Error) => this.logger.error(`${label}: ${err.message}`));
  }

  private async one(sql: string, params: unknown[]): Promise<Row | undefined> {
    const rows: Row[] = await this.dataSource.query(sql, params);
    return rows[0];
  }

  private async actorName(userId: string | null | undefined): Promise<string> {
    if (!userId) return '';
    return String((await this.one('SELECT full_name AS name FROM users WHERE id = ?', [userId]))?.name ?? '');
  }

  // ── sales invoices ──────────────────────────────────

  private salesInvoice(id: string) {
    return this.one(
      `SELECT si.id, si.invoice_number AS number, si.branch_id AS branchId, si.payment_type AS paymentType,
              si.total_amount AS total, si.discount_amount AS discount, si.is_quick_sale AS quick,
              si.customer_id AS customerId, si.reversal_reason AS reason,
              COALESCE(c.name, si.walk_in_customer_name, '') AS customer, b.name AS branch,
              c.credit_limit AS creditLimit
         FROM sales_invoices si
         LEFT JOIN customers c ON c.id = si.customer_id
         LEFT JOIN branches b ON b.id = si.branch_id
        WHERE si.id = ?`,
      [id],
    );
  }

  /** Posted invoice (normal or quick sale) + commission + credit-limit + stock checks. */
  salesInvoicePosted(id: string, actorId: string | undefined): void {
    this.run('salesInvoicePosted', async () => {
      const inv = await this.salesInvoice(id);
      if (!inv) return;
      const actor = await this.actorName(actorId);
      const quick = !!Number(inv.quick);
      const params = {
        number: inv.number,
        customer: inv.customer,
        amount: money(inv.total),
        paymentLabel: PAYMENT_LABELS[String(inv.paymentType)] ?? String(inv.paymentType ?? ''),
        branch: inv.branch ?? '',
        actor,
      };
      await this.notifications.emit(quick ? NotificationType.QUICK_SALE_POSTED : NotificationType.SALES_INVOICE_POSTED, {
        branchIds: [inv.branchId as string],
        excludeUserIds: [actorId],
        staff: {
          severity: NotificationSeverity.SUCCESS,
          title: quick ? 'بيع سريع {number}' : 'فاتورة بيع جديدة {number}',
          body: '{customer} — {amount} ({paymentLabel}) · {branch} · بواسطة {actor}',
          params,
          link: ERP.salesInvoice(id),
          entityType: 'sales_invoice',
          entityId: id,
          branchId: (inv.branchId as string) ?? null,
          actorUserId: actorId ?? null,
        },
      });
      await this.commissionEarned(inv, id);
      if (inv.paymentType === 'credit') await this.creditLimitCheck(inv, actorId);
      if (quick) await this.stockCheck('SELECT product_id AS productId, warehouse_id AS warehouseId FROM sales_invoice_items WHERE sales_invoice_id = ? AND deleted_at IS NULL', [id], actorId);
    });
  }

  salesInvoiceReversed(id: string, actorId: string | undefined): void {
    this.run('salesInvoiceReversed', async () => {
      const inv = await this.salesInvoice(id);
      if (!inv) return;
      await this.notifications.emit(NotificationType.SALES_INVOICE_REVERSED, {
        branchIds: [inv.branchId as string],
        excludeUserIds: [actorId],
        staff: {
          severity: NotificationSeverity.DANGER,
          title: 'تم عكس فاتورة البيع {number}',
          body: '{customer} — {amount} · السبب: {reason} · بواسطة {actor}',
          params: { number: inv.number, customer: inv.customer, amount: money(inv.total), reason: inv.reason ?? '—', actor: await this.actorName(actorId) },
          link: ERP.salesInvoice(id),
          entityType: 'sales_invoice',
          entityId: id,
          branchId: (inv.branchId as string) ?? null,
          actorUserId: actorId ?? null,
        },
      });
    });
  }

  /** Each salesperson on the invoice → their portal («مبيعاتي»). */
  private async commissionEarned(inv: Row, id: string): Promise<void> {
    const rows: { employeeId: string; amount: string }[] = await this.dataSource.query(
      `SELECT employee_id AS employeeId, SUM(amount) AS amount FROM sales_invoice_commissions
        WHERE sales_invoice_id = ? AND deleted_at IS NULL AND employee_id IS NOT NULL GROUP BY employee_id`,
      [id],
    );
    for (const r of rows) {
      await this.notifications.emit(NotificationType.SALES_COMMISSION_EARNED, {
        employeeId: r.employeeId,
        employee: {
          severity: NotificationSeverity.SUCCESS,
          title: 'تم ترحيل فاتورة لك فيها عمولة',
          body: 'فاتورة {number} — {customer} · عمولتك {amount}',
          params: { number: inv.number, customer: inv.customer, amount: money(r.amount) },
          link: '/sales',
          entityType: 'sales_invoice',
          entityId: id,
          branchId: (inv.branchId as string) ?? null,
        },
      });
    }
  }

  private async creditLimitCheck(inv: Row, actorId: string | undefined): Promise<void> {
    const limit = Number(inv.creditLimit) || 0;
    if (!inv.customerId || limit <= 0) return;
    const bal = await this.one(
      'SELECT COALESCE(SUM(debit - credit), 0) AS balance FROM customer_transactions WHERE customer_id = ? AND deleted_at IS NULL',
      [inv.customerId],
    );
    const balance = Number(bal?.balance) || 0;
    if (balance <= limit) return;
    await this.notifications.emit(NotificationType.CUSTOMER_CREDIT_LIMIT, {
      branchIds: [inv.branchId as string],
      staff: {
        severity: NotificationSeverity.WARNING,
        title: 'العميل {customer} تجاوز حد الائتمان',
        body: 'الرصيد {balance} — الحد {limit} · بعد الفاتورة {number}',
        params: { customer: inv.customer, balance: money(balance), limit: money(limit), number: inv.number },
        link: ERP.salesInvoice(String(inv.id)),
        entityType: 'customer',
        entityId: String(inv.customerId),
        branchId: (inv.branchId as string) ?? null,
        actorUserId: actorId ?? null,
      },
    });
  }

  // ── delivery ────────────────────────────────────────

  private delivery(id: string) {
    return this.one(
      `SELECT d.id, d.delivery_number AS number, d.invoice_number AS invoice, d.branch_id AS branchId,
              DATE_FORMAT(d.expected_delivery_date, '%Y-%m-%d') AS expectedDate, d.reversal_reason AS reason,
              COALESCE(c.name, si.walk_in_customer_name, '') AS customer, si.delivery_status AS invoiceStatus
         FROM sales_deliveries d
         LEFT JOIN customers c ON c.id = d.customer_id
         LEFT JOIN sales_invoices si ON si.id = d.sales_invoice_id
        WHERE d.id = ?`,
      [id],
    );
  }

  private deliveryItem(itemId: string) {
    return this.one(
      `SELECT product_name AS product, product_id AS productId, warehouse_id AS warehouseId,
              COALESCE(ordered_quantity, quantity) AS ordered, delivered_quantity AS delivered, cancelled_quantity AS cancelled
         FROM sales_delivery_items WHERE id = ?`,
      [itemId],
    );
  }

  private statusLabel(status: unknown): string {
    return status === 'delivered' ? 'تم تسليم الفاتورة بالكامل' : status === 'partial' ? 'تسليم جزئي' : 'تم التسليم';
  }

  /** One line confirmed (itemId) or the whole note posted (itemId = null). */
  deliveryConfirmed(id: string, itemId: string | null, actorId: string | undefined, fromWarehouseId?: string | null): void {
    this.run('deliveryConfirmed', async () => {
      const d = await this.delivery(id);
      if (!d) return;
      const item = itemId ? await this.deliveryItem(itemId) : undefined;
      const statusLabel = this.statusLabel(d.invoiceStatus);
      await this.notifications.emit(NotificationType.SALES_DELIVERY_CONFIRMED, {
        branchIds: [d.branchId as string],
        excludeUserIds: [actorId],
        staff: {
          severity: NotificationSeverity.SUCCESS,
          title: 'تسليم للعميل {customer}',
          body: item
            ? '{product} — تم تسليم {delivered} من {ordered} · فاتورة {invoice} · {statusLabel}'
            : 'إذن التسليم {number} · فاتورة {invoice} · {statusLabel}',
          params: {
            customer: d.customer,
            product: item?.product ?? '',
            delivered: qty(item?.delivered),
            ordered: qty(item?.ordered),
            number: d.number ?? '',
            invoice: d.invoice ?? '',
            statusLabel,
            actor: await this.actorName(actorId),
          },
          link: ERP.delivery(id),
          entityType: 'sales_delivery',
          entityId: id,
          branchId: (d.branchId as string) ?? null,
          actorUserId: actorId ?? null,
        },
      });
      if (itemId) {
        if (item?.productId) {
          await this.stockLevels([{ productId: String(item.productId), warehouseId: String(fromWarehouseId || item.warehouseId) }], actorId);
        }
      } else {
        await this.stockCheck('SELECT product_id AS productId, warehouse_id AS warehouseId FROM sales_delivery_items WHERE sales_delivery_id = ? AND deleted_at IS NULL', [id], actorId);
      }
    });
  }

  deliveryLineCancelled(id: string, itemId: string, reason: string | null | undefined, actorId: string | undefined): void {
    this.run('deliveryLineCancelled', async () => {
      const [d, item] = await Promise.all([this.delivery(id), this.deliveryItem(itemId)]);
      if (!d) return;
      await this.notifications.emit(NotificationType.SALES_DELIVERY_CANCELLED, {
        branchIds: [d.branchId as string],
        excludeUserIds: [actorId],
        staff: {
          severity: NotificationSeverity.WARNING,
          title: 'إلغاء بند تسليم — فاتورة {invoice}',
          body: '{product} × {qty} · {customer} · السبب: {reason} · بواسطة {actor}',
          params: { invoice: d.invoice ?? '', product: item?.product ?? '', qty: qty(item?.cancelled), customer: d.customer, reason: reason || '—', actor: await this.actorName(actorId) },
          link: ERP.delivery(id),
          entityType: 'sales_delivery',
          entityId: id,
          branchId: (d.branchId as string) ?? null,
          actorUserId: actorId ?? null,
        },
      });
    });
  }

  /** A delivered line (itemId) or the whole note (itemId = null) was reversed. */
  deliveryReversed(id: string, itemId: string | null, actorId: string | undefined): void {
    this.run('deliveryReversed', async () => {
      const [d, item] = await Promise.all([this.delivery(id), itemId ? this.deliveryItem(itemId) : Promise.resolve(undefined)]);
      if (!d) return;
      await this.notifications.emit(NotificationType.SALES_DELIVERY_REVERSED, {
        branchIds: [d.branchId as string],
        excludeUserIds: [actorId],
        staff: {
          severity: NotificationSeverity.DANGER,
          title: 'عكس تسليم — فاتورة {invoice}',
          body: item ? '{product} · {customer} · بواسطة {actor}' : 'إذن التسليم {number} · {customer} · بواسطة {actor}',
          params: { invoice: d.invoice ?? '', product: item?.product ?? '', number: d.number ?? '', customer: d.customer, actor: await this.actorName(actorId) },
          link: ERP.delivery(id),
          entityType: 'sales_delivery',
          entityId: id,
          branchId: (d.branchId as string) ?? null,
          actorUserId: actorId ?? null,
        },
      });
    });
  }

  deliveryDateChanged(id: string, previous: string | null | undefined, actorId: string | undefined): void {
    this.run('deliveryDateChanged', async () => {
      const d = await this.delivery(id);
      if (!d) return;
      const date = d.expectedDate ? String(d.expectedDate) : '—';
      if ((previous ?? '—') === date) return;
      await this.notifications.emit(NotificationType.SALES_DELIVERY_DATE_CHANGED, {
        branchIds: [d.branchId as string],
        excludeUserIds: [actorId],
        staff: {
          severity: NotificationSeverity.INFO,
          title: 'تغيير موعد التسليم — فاتورة {invoice}',
          body: '{customer} · الموعد الجديد {date} · بواسطة {actor}',
          params: { invoice: d.invoice ?? '', customer: d.customer, date, actor: await this.actorName(actorId) },
          link: ERP.delivery(id),
          entityType: 'sales_delivery',
          entityId: id,
          branchId: (d.branchId as string) ?? null,
          actorUserId: actorId ?? null,
        },
      });
    });
  }

  /** Current expected date (read before the change, to skip no-op edits). */
  async deliveryExpectedDate(id: string): Promise<string | null> {
    try {
      const r = await this.one("SELECT DATE_FORMAT(expected_delivery_date, '%Y-%m-%d') AS d FROM sales_deliveries WHERE id = ?", [id]);
      return r?.d ? String(r.d) : null;
    } catch {
      return null;
    }
  }

  // ── sales returns ───────────────────────────────────

  salesReturn(id: string, kind: 'posted' | 'reversed', actorId: string | undefined): void {
    this.run(`salesReturn.${kind}`, async () => {
      const r = await this.one(
        `SELECT sr.return_number AS number, sr.invoice_number AS invoice, sr.branch_id AS branchId, sr.total_amount AS total,
                sr.reversal_reason AS reason, COALESCE(c.name, si.walk_in_customer_name, '') AS customer
           FROM sales_returns sr
           LEFT JOIN customers c ON c.id = sr.customer_id
           LEFT JOIN sales_invoices si ON si.id = sr.sales_invoice_id
          WHERE sr.id = ?`,
        [id],
      );
      if (!r) return;
      const posted = kind === 'posted';
      await this.notifications.emit(posted ? NotificationType.SALES_RETURN_POSTED : NotificationType.SALES_RETURN_REVERSED, {
        branchIds: [r.branchId as string],
        excludeUserIds: [actorId],
        staff: {
          severity: posted ? NotificationSeverity.WARNING : NotificationSeverity.DANGER,
          title: posted ? 'مرتجع مبيعات {number}' : 'تم عكس مرتجع المبيعات {number}',
          body: posted ? '{customer} — {amount} · فاتورة {invoice} · بواسطة {actor}' : '{customer} — {amount} · السبب: {reason} · بواسطة {actor}',
          params: { number: r.number, invoice: r.invoice ?? '', customer: r.customer, amount: money(r.total), reason: r.reason ?? '—', actor: await this.actorName(actorId) },
          link: ERP.salesReturn(id),
          entityType: 'sales_return',
          entityId: id,
          branchId: (r.branchId as string) ?? null,
          actorUserId: actorId ?? null,
        },
      });
    });
  }

  // ── purchases ───────────────────────────────────────

  purchaseInvoice(id: string, kind: 'posted' | 'reversed', actorId: string | undefined): void {
    this.run(`purchaseInvoice.${kind}`, async () => {
      const p = await this.one(
        `SELECT pi.invoice_number AS number, pi.supplier_invoice_number AS supplierNumber, pi.branch_id AS branchId,
                pi.total_amount AS total, pi.payment_type AS paymentType, pi.reversal_reason AS reason,
                pi.landed_expenses AS landed, s.name AS supplier, b.name AS branch
           FROM purchase_invoices pi
           LEFT JOIN suppliers s ON s.id = pi.supplier_id
           LEFT JOIN branches b ON b.id = pi.branch_id
          WHERE pi.id = ?`,
        [id],
      );
      if (!p) return;
      const posted = kind === 'posted';
      const landedTotal = this.landedTotal(p.landed);
      await this.notifications.emit(posted ? NotificationType.PURCHASE_INVOICE_POSTED : NotificationType.PURCHASE_INVOICE_REVERSED, {
        branchIds: [p.branchId as string],
        excludeUserIds: [actorId],
        staff: {
          severity: posted ? NotificationSeverity.SUCCESS : NotificationSeverity.DANGER,
          title: posted ? 'فاتورة مشتريات جديدة {number}' : 'تم عكس فاتورة المشتريات {number}',
          body: posted
            ? landedTotal > 0
              ? '{supplier} — {amount} ({paymentLabel}) + مصاريف محمّلة {landed} · {branch} · بواسطة {actor}'
              : '{supplier} — {amount} ({paymentLabel}) · {branch} · بواسطة {actor}'
            : '{supplier} — {amount} · السبب: {reason} · بواسطة {actor}',
          params: {
            number: p.number,
            supplier: p.supplier ?? '',
            amount: money(p.total),
            paymentLabel: PAYMENT_LABELS[String(p.paymentType)] ?? String(p.paymentType ?? ''),
            landed: money(landedTotal),
            branch: p.branch ?? '',
            reason: p.reason ?? '—',
            actor: await this.actorName(actorId),
          },
          link: ERP.purchaseInvoice(id),
          entityType: 'purchase_invoice',
          entityId: id,
          branchId: (p.branchId as string) ?? null,
          actorUserId: actorId ?? null,
        },
      });
    });
  }

  private landedTotal(raw: unknown): number {
    try {
      const list = (typeof raw === 'string' ? JSON.parse(raw) : raw) as { amount?: number | string }[] | null;
      return Array.isArray(list) ? list.reduce((s, x) => s + (Number(x?.amount) || 0), 0) : 0;
    } catch {
      return 0;
    }
  }

  purchaseReturn(id: string, kind: 'posted' | 'reversed', actorId: string | undefined): void {
    this.run(`purchaseReturn.${kind}`, async () => {
      const r = await this.one(
        `SELECT pr.return_number AS number, pr.invoice_number AS invoice, pr.branch_id AS branchId, pr.total_amount AS total,
                pr.reversal_reason AS reason, s.name AS supplier
           FROM purchase_returns pr LEFT JOIN suppliers s ON s.id = pr.supplier_id
          WHERE pr.id = ?`,
        [id],
      );
      if (!r) return;
      const posted = kind === 'posted';
      await this.notifications.emit(posted ? NotificationType.PURCHASE_RETURN_POSTED : NotificationType.PURCHASE_RETURN_REVERSED, {
        branchIds: [r.branchId as string],
        excludeUserIds: [actorId],
        staff: {
          severity: posted ? NotificationSeverity.WARNING : NotificationSeverity.DANGER,
          title: posted ? 'مرتجع مشتريات {number}' : 'تم عكس مرتجع المشتريات {number}',
          body: posted ? '{supplier} — {amount} · فاتورة {invoice} · بواسطة {actor}' : '{supplier} — {amount} · السبب: {reason} · بواسطة {actor}',
          params: { number: r.number, invoice: r.invoice ?? '', supplier: r.supplier ?? '', amount: money(r.total), reason: r.reason ?? '—', actor: await this.actorName(actorId) },
          link: ERP.purchaseReturn(id),
          entityType: 'purchase_return',
          entityId: id,
          branchId: (r.branchId as string) ?? null,
          actorUserId: actorId ?? null,
        },
      });
      if (posted) {
        await this.stockCheck('SELECT product_id AS productId, warehouse_id AS warehouseId FROM purchase_return_items WHERE purchase_return_id = ? AND deleted_at IS NULL', [id], actorId);
      }
    });
  }

  // ── stock level ─────────────────────────────────────

  private async stockCheck(sql: string, params: unknown[], actorId: string | undefined): Promise<void> {
    const pairs: { productId: string; warehouseId: string }[] = await this.dataSource.query(sql, params);
    await this.stockLevels(pairs, actorId);
  }

  /**
   * After stock went out: each product/warehouse at or below its reorder point
   * («وصل لحد إعادة الطلب») or at zero («نفد») — once a day per product+warehouse.
   */
  private async stockLevels(pairs: { productId: string; warehouseId: string }[], actorId: string | undefined): Promise<void> {
    const seen = new Set<string>();
    const list = pairs.filter((p) => p.productId && p.warehouseId && !seen.has(`${p.productId}:${p.warehouseId}`) && seen.add(`${p.productId}:${p.warehouseId}`));
    if (!list.length) return;
    const rows: Row[] = await this.dataSource.query(
      `SELECT p.id AS productId, p.name AS product, p.reorder_point AS reorderPoint, w.id AS warehouseId, w.name AS warehouse,
              w.branch_id AS branchId, COALESCE(ws.quantity, 0) AS quantity
         FROM products p
         INNER JOIN warehouses w ON w.id IN (?)
         LEFT JOIN warehouse_stock ws ON ws.product_id = p.id AND ws.warehouse_id = w.id AND ws.deleted_at IS NULL
        WHERE p.id IN (?) AND p.track_inventory = 1 AND p.deleted_at IS NULL`,
      [[...new Set(list.map((p) => p.warehouseId))], [...new Set(list.map((p) => p.productId))]],
    );
    const wanted = new Set(list.map((p) => `${p.productId}:${p.warehouseId}`));
    const today = new Date().toISOString().slice(0, 10);
    for (const r of rows) {
      if (!wanted.has(`${r.productId}:${r.warehouseId}`)) continue;
      const q = Number(r.quantity) || 0;
      const reorder = Number(r.reorderPoint) || 0;
      const out = q <= 0;
      if (!out && !(reorder > 0 && q <= reorder)) continue;
      const type = out ? NotificationType.STOCK_OUT : NotificationType.STOCK_REORDER;
      await this.notifications.emit(type, {
        branchIds: [r.branchId as string],
        staff: {
          severity: out ? NotificationSeverity.DANGER : NotificationSeverity.WARNING,
          title: out ? 'نفد {product} من {warehouse}' : '{product} وصل لحد إعادة الطلب',
          body: out ? 'الرصيد الحالي {qty}' : 'المتاح {qty} في {warehouse} — حد الطلب {reorder}',
          params: { product: r.product, warehouse: r.warehouse, qty: qty(q), reorder: qty(reorder) },
          link: ERP.balances,
          entityType: 'product',
          entityId: String(r.productId),
          branchId: (r.branchId as string) ?? null,
          actorUserId: actorId ?? null,
          dedupeKey: `${type}:${String(r.productId)}:${String(r.warehouseId)}:${today}`,
        },
      });
    }
  }
}
