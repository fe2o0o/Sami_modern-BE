import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { NotificationService } from '../notification.service';
import { NotificationSeverity, NotificationType } from '../notification.enum';
import { SalesNotifications } from './sales.notifications';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- raw SQL rows
type Row = Record<string, any>;

/** Who did it: an ERP user, or an employee from «بوابة الموظف» (label = their name). */
export interface MfgActor {
  userId?: string | null;
  label?: string | null;
}

function qty(v: unknown): string {
  return (Number(v) || 0).toLocaleString('en-US', { maximumFractionDigits: 3 });
}
function money(v: unknown): string {
  return (Number(v) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/**
 * Manufacturing orders and stages. Called by the ERP and portal controllers
 * after the action committed; fire-and-forget. Who receives each one is the
 * admin's rule («إعدادات الإشعارات») — out of the box, the admin.
 */
@Injectable()
export class ManufacturingNotifications {
  private readonly logger = new Logger(ManufacturingNotifications.name);

  constructor(
    private readonly notifications: NotificationService,
    private readonly stock: SalesNotifications,
    private readonly dataSource: DataSource,
  ) {}

  private run(label: string, fn: () => Promise<void>): void {
    void fn().catch((err: Error) => this.logger.error(`${label}: ${err.message}`));
  }

  private async one(sql: string, params: unknown[]): Promise<Row | undefined> {
    return ((await this.dataSource.query(sql, params)) as Row[])[0];
  }

  private async actorName(actor: MfgActor): Promise<string> {
    if (actor.label) return actor.label.replace(/\s*\(بوابة الموظف\)\s*$/, '');
    if (!actor.userId) return '';
    return String((await this.one('SELECT full_name AS name FROM users WHERE id = ?', [actor.userId]))?.name ?? '');
  }

  private order(id: string) {
    return this.one(
      `SELECT mo.id, mo.order_number AS number, mo.product_name AS product, mo.quantity, mo.branch_id AS branchId,
              COALESCE(mo.customer_name, c.name) AS customer, DATE_FORMAT(mo.delivery_date, '%Y-%m-%d') AS deliveryDate,
              mo.source_number AS source, mo.stages_done AS stagesDone, mo.stages_total AS stagesTotal,
              mo.factory_supplier_name AS factory, w.name AS warehouse
         FROM manufacturing_orders mo
         LEFT JOIN customers c ON c.id = mo.customer_id
         LEFT JOIN warehouses w ON w.id = mo.warehouse_id
        WHERE mo.id = ?`,
      [id],
    );
  }

  private async emitOrder(
    type: NotificationType,
    id: string,
    actor: MfgActor,
    text: { title: string; body: string; severity: NotificationSeverity },
    extra: Record<string, string | number> = {},
  ): Promise<Row | undefined> {
    const o = await this.order(id);
    if (!o) return undefined;
    await this.notifications.emit(type, {
      branchIds: [o.branchId],
      excludeUserIds: [actor.userId],
      staff: {
        severity: text.severity,
        title: text.title,
        body: text.body,
        params: {
          number: o.number,
          product: o.product ?? '',
          qty: qty(o.quantity),
          customer: o.customer || '—',
          date: o.deliveryDate ?? '—',
          source: o.source ?? '',
          warehouse: o.warehouse ?? '',
          done: Number(o.stagesDone) || 0,
          total: Number(o.stagesTotal) || 0,
          actor: await this.actorName(actor),
          ...extra,
        },
        link: `/app/manufacturing/orders/${id}`,
        entityType: 'manufacturing_order',
        entityId: id,
        branchId: (o.branchId as string) ?? null,
        actorUserId: actor.userId ?? null,
      },
    });
    return o;
  }

  // ── orders ──────────────────────────────────────────

  created(id: string, actor: MfgActor): void {
    this.run('created', async () => {
      const o = await this.order(id);
      await this.emitOrder(NotificationType.MANUFACTURING_ORDER_CREATED, id, actor, {
        severity: NotificationSeverity.INFO,
        title: 'أمر تصنيع جديد {number}',
        body: o?.source
          ? '{product} × {qty} — العميل: {customer} · فاتورة {source} · التسليم {date} · بواسطة {actor}'
          : '{product} × {qty} — العميل: {customer} · التسليم {date} · بواسطة {actor}',
      });
    });
  }

  /** Orders the posted invoice created for its manufacturing lines. */
  createdFromInvoice(invoiceId: string, actor: MfgActor): void {
    this.run('createdFromInvoice', async () => {
      const rows: { id: string }[] = await this.dataSource.query(
        `SELECT mo.id FROM manufacturing_orders mo
           INNER JOIN sales_invoice_items si ON si.id = mo.sales_invoice_item_id
          WHERE si.sales_invoice_id = ? AND mo.deleted_at IS NULL AND mo.created_at >= NOW() - INTERVAL 10 MINUTE`,
        [invoiceId],
      );
      for (const r of rows) this.created(r.id, actor);
    });
  }

  /** The order re-created from a delivery line («إنشاء أمر تصنيع»). */
  createdFromDeliveryItem(itemId: string, actor: MfgActor): void {
    this.run('createdFromDeliveryItem', async () => {
      const r = await this.one('SELECT manufacturing_order_id AS id FROM sales_delivery_items WHERE id = ?', [itemId]);
      if (r?.id) this.created(String(r.id), actor);
    });
  }

  started(id: string, actor: MfgActor): void {
    this.run('started', async () => {
      await this.emitOrder(NotificationType.MANUFACTURING_ORDER_STARTED, id, actor, {
        severity: NotificationSeverity.INFO,
        title: 'بدأ تنفيذ أمر التصنيع {number}',
        body: '{product} × {qty} — العميل: {customer} · التسليم {date} · بواسطة {actor}',
      });
    });
  }

  produced(id: string, actor: MfgActor): void {
    this.run('produced', async () => {
      await this.emitOrder(NotificationType.MANUFACTURING_ORDER_PRODUCED, id, actor, {
        severity: NotificationSeverity.SUCCESS,
        title: 'أمر التصنيع {number} جاهز',
        body: '{product} × {qty} دخل {warehouse} — العميل: {customer} · جاهز للتسليم · بواسطة {actor}',
      });
      // components left their warehouses
      await this.stock.stockCheck(
        `SELECT component_product_id AS productId, warehouse_id AS warehouseId FROM manufacturing_order_components
          WHERE manufacturing_order_id = ? AND deleted_at IS NULL AND warehouse_id IS NOT NULL`,
        [id],
        actor.userId ?? undefined,
      );
    });
  }

  productionReversed(id: string, reason: string | null | undefined, actor: MfgActor): void {
    this.run('productionReversed', async () => {
      await this.emitOrder(
        NotificationType.MANUFACTURING_ORDER_PRODUCTION_REVERSED,
        id,
        actor,
        { severity: NotificationSeverity.DANGER, title: 'عكس إنتاج أمر التصنيع {number}', body: '{product} × {qty} · السبب: {reason} · بواسطة {actor}' },
        { reason: reason || '—' },
      );
    });
  }

  cancelled(id: string, actor: MfgActor): void {
    this.run('cancelled', async () => {
      await this.emitOrder(NotificationType.MANUFACTURING_ORDER_CANCELLED, id, actor, {
        severity: NotificationSeverity.WARNING,
        title: 'إلغاء أمر التصنيع {number}',
        body: '{product} × {qty} — العميل: {customer} · بواسطة {actor}',
      });
    });
  }

  // ── stages ──────────────────────────────────────────

  stageMoved(orderId: string, stageRowId: string, action: 'start' | 'complete' | 'undo', actor: MfgActor): void {
    this.run(`stage.${action}`, async () => {
      const s = await this.one('SELECT stage_name AS stage FROM manufacturing_order_stages WHERE id = ?', [stageRowId]);
      const stage = String(s?.stage ?? '');
      if (action === 'start') {
        await this.emitOrder(
          NotificationType.MANUFACTURING_STAGE_STARTED,
          orderId,
          actor,
          { severity: NotificationSeverity.INFO, title: 'بدأت مرحلة {stage} — أمر {number}', body: '{product} × {qty} · بواسطة {actor}' },
          { stage },
        );
        return;
      }
      if (action === 'undo') {
        await this.emitOrder(
          NotificationType.MANUFACTURING_STAGE_UNDONE,
          orderId,
          actor,
          { severity: NotificationSeverity.WARNING, title: 'تراجع عن مرحلة {stage} — أمر {number}', body: '{product} × {qty} · {done}/{total} مراحل · بواسطة {actor}' },
          { stage },
        );
        return;
      }
      const o = await this.emitOrder(
        NotificationType.MANUFACTURING_STAGE_COMPLETED,
        orderId,
        actor,
        { severity: NotificationSeverity.SUCCESS, title: 'اكتملت مرحلة {stage} — أمر {number}', body: '{product} × {qty} · {done}/{total} مراحل · بواسطة {actor}' },
        { stage },
      );
      if (o && Number(o.stagesTotal) > 0 && Number(o.stagesDone) >= Number(o.stagesTotal)) {
        await this.emitOrder(NotificationType.MANUFACTURING_STAGES_DONE, orderId, actor, {
          severity: NotificationSeverity.SUCCESS,
          title: 'كل مراحل أمر التصنيع {number} اكتملت',
          body: '{product} × {qty} — العميل: {customer} · جاهز للإنتاج والترحيل للمخزن',
        });
      }
      await this.wages(orderId, stageRowId, stage, o);
    });
  }

  /** Each worker paid on the completed stage → their portal inbox. */
  private async wages(orderId: string, stageRowId: string, stage: string, o: Row | undefined): Promise<void> {
    const rows: { employeeId: string; amount: string }[] = await this.dataSource.query(
      `SELECT employee_id AS employeeId, SUM(wage_amount) AS amount FROM manufacturing_order_stage_workers
        WHERE order_stage_id = ? AND deleted_at IS NULL AND employee_id IS NOT NULL GROUP BY employee_id`,
      [stageRowId],
    );
    if (!rows.length) {
      const single = await this.one(
        'SELECT employee_id AS employeeId, wage_amount AS amount FROM manufacturing_order_stages WHERE id = ? AND employee_id IS NOT NULL',
        [stageRowId],
      );
      if (single?.employeeId) rows.push({ employeeId: String(single.employeeId), amount: String(single.amount ?? 0) });
    }
    for (const r of rows) {
      if (!(Number(r.amount) > 0)) continue;
      await this.notifications.emit(NotificationType.MANUFACTURING_WAGE_RECORDED, {
        employeeId: r.employeeId,
        employee: {
          severity: NotificationSeverity.SUCCESS,
          title: 'تم تسجيل أجرك عن مرحلة {stage}',
          body: 'أمر {number} — {product} · {amount}',
          params: { stage, number: o?.number ?? '', product: o?.product ?? '', amount: money(r.amount) },
          entityType: 'manufacturing_order',
          entityId: orderId,
          branchId: (o?.branchId as string) ?? null,
        },
      });
    }
  }
}
