import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { NotificationService } from '../notification.service';
import { NotificationSeverity, NotificationType } from '../notification.enum';
import { SalesNotifications } from './sales.notifications';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- raw SQL rows
type Row = Record<string, any>;

function money(v: unknown): string {
  return (Number(v) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function qty(v: unknown): string {
  return (Number(v) || 0).toLocaleString('en-US', { maximumFractionDigits: 3 });
}

/**
 * Inventory documents: stock transfers and adjustments (posted / reversed),
 * then the reorder / out-of-stock check on the warehouses they touched.
 * Called by the controllers after the action committed; fire-and-forget.
 */
@Injectable()
export class InventoryNotifications {
  private readonly logger = new Logger(InventoryNotifications.name);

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

  private async actorName(userId: string | null | undefined): Promise<string> {
    if (!userId) return '';
    return String((await this.one('SELECT full_name AS name FROM users WHERE id = ?', [userId]))?.name ?? '');
  }

  transfer(id: string, kind: 'posted' | 'reversed', actorId: string | undefined): void {
    this.run(`transfer.${kind}`, async () => {
      const t = await this.one(
        `SELECT st.transfer_number AS number, st.branch_id AS branchId, st.total_value AS total, st.reversal_reason AS reason,
                st.from_warehouse_id AS fromId, st.to_warehouse_id AS toId,
                wf.name AS fromName, wf.branch_id AS fromBranch, wt.name AS toName, wt.branch_id AS toBranch,
                (SELECT COUNT(*) FROM stock_transfer_items i WHERE i.stock_transfer_id = st.id AND i.deleted_at IS NULL) AS lineCount,
                (SELECT COALESCE(SUM(i.quantity), 0) FROM stock_transfer_items i WHERE i.stock_transfer_id = st.id AND i.deleted_at IS NULL) AS qty
           FROM stock_transfers st
           LEFT JOIN warehouses wf ON wf.id = st.from_warehouse_id
           LEFT JOIN warehouses wt ON wt.id = st.to_warehouse_id
          WHERE st.id = ?`,
        [id],
      );
      if (!t) return;
      const posted = kind === 'posted';
      await this.notifications.emit(posted ? NotificationType.STOCK_TRANSFER_POSTED : NotificationType.STOCK_TRANSFER_REVERSED, {
        // both ends: the sending and the receiving branch
        branchIds: [t.fromBranch, t.toBranch, t.branchId],
        excludeUserIds: [actorId],
        staff: {
          severity: posted ? NotificationSeverity.INFO : NotificationSeverity.DANGER,
          title: posted ? 'تحويل مخزني {number}' : 'تم عكس التحويل المخزني {number}',
          body: posted
            ? 'من {from} إلى {to} — {lines} صنف ({qty} وحدة) بقيمة {amount} · بواسطة {actor}'
            : 'من {from} إلى {to} · السبب: {reason} · بواسطة {actor}',
          params: {
            number: t.number,
            from: t.fromName ?? '',
            to: t.toName ?? '',
            lines: Number(t.lineCount) || 0,
            qty: qty(t.qty),
            amount: money(t.total),
            reason: t.reason ?? '—',
            actor: await this.actorName(actorId),
          },
          link: `/app/inventory/transfers/${id}`,
          entityType: 'stock_transfer',
          entityId: id,
          branchId: (t.fromBranch as string) ?? (t.branchId as string) ?? null,
          actorUserId: actorId ?? null,
        },
      });
      // stock left the source on posting, the destination on reversal
      await this.stock.stockCheck(
        'SELECT product_id AS productId, ? AS warehouseId FROM stock_transfer_items WHERE stock_transfer_id = ? AND deleted_at IS NULL',
        [posted ? t.fromId : t.toId, id],
        actorId,
      );
    });
  }

  adjustment(id: string, kind: 'posted' | 'reversed', actorId: string | undefined): void {
    this.run(`adjustment.${kind}`, async () => {
      const a = await this.one(
        `SELECT ia.adjustment_number AS number, ia.branch_id AS branchId, ia.total_value AS total, ia.reversal_reason AS reason,
                ia.warehouse_id AS warehouseId, w.name AS warehouse, w.branch_id AS whBranch,
                SUM(CASE WHEN i.adjustment_type = 'increase' THEN 1 ELSE 0 END) AS incLines,
                SUM(CASE WHEN i.adjustment_type = 'decrease' THEN 1 ELSE 0 END) AS decLines,
                COALESCE(SUM(CASE WHEN i.adjustment_type = 'increase' THEN i.line_value ELSE 0 END), 0) AS incValue,
                COALESCE(SUM(CASE WHEN i.adjustment_type = 'decrease' THEN i.line_value ELSE 0 END), 0) AS decValue
           FROM inventory_adjustments ia
           LEFT JOIN warehouses w ON w.id = ia.warehouse_id
           LEFT JOIN inventory_adjustment_items i ON i.inventory_adjustment_id = ia.id AND i.deleted_at IS NULL
          WHERE ia.id = ?
          GROUP BY ia.id`,
        [id],
      );
      if (!a) return;
      const posted = kind === 'posted';
      const dec = Number(a.decLines) || 0;
      await this.notifications.emit(posted ? NotificationType.INVENTORY_ADJUSTMENT_POSTED : NotificationType.INVENTORY_ADJUSTMENT_REVERSED, {
        branchIds: [a.whBranch, a.branchId],
        excludeUserIds: [actorId],
        staff: {
          severity: posted ? (dec ? NotificationSeverity.WARNING : NotificationSeverity.INFO) : NotificationSeverity.DANGER,
          title: posted ? 'تسوية مخزون {number}' : 'تم عكس تسوية المخزون {number}',
          body: posted
            ? '{warehouse} — زيادة {inc} صنف ({incValue}) · عجز {dec} صنف ({decValue}) · بواسطة {actor}'
            : '{warehouse} · السبب: {reason} · بواسطة {actor}',
          params: {
            number: a.number,
            warehouse: a.warehouse ?? '',
            inc: Number(a.incLines) || 0,
            dec,
            incValue: money(a.incValue),
            decValue: money(a.decValue),
            reason: a.reason ?? '—',
            actor: await this.actorName(actorId),
          },
          link: `/app/inventory/adjustments/${id}`,
          entityType: 'inventory_adjustment',
          entityId: id,
          branchId: (a.whBranch as string) ?? (a.branchId as string) ?? null,
          actorUserId: actorId ?? null,
        },
      });
      // stock went down: decrease lines on posting, increase lines on reversal
      await this.stock.stockCheck(
        'SELECT product_id AS productId, ? AS warehouseId FROM inventory_adjustment_items WHERE inventory_adjustment_id = ? AND adjustment_type = ? AND deleted_at IS NULL',
        [a.warehouseId, id, posted ? 'decrease' : 'increase'],
        actorId,
      );
    });
  }
}
