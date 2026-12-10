import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { NotificationService } from '../notification.service';
import { NotificationSeverity, NotificationType } from '../notification.enum';
import { InventoryNotifications } from './inventory.notifications';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- raw SQL rows
type Row = Record<string, any>;

function money(v: unknown): string {
  return (Number(v) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** Portal route of a sheet («بوابة الموظف»). */
const PORTAL_SHEET = (id: string) => `/audit/${id}`;
const ERP_SHEET = (id: string) => `/app/inventory/audits/sheets/${id}`;

/** Who acted: an ERP user, or a portal employee (by name). */
export interface AuditNotifyActor {
  userId?: string | null;
  employeeId?: string | null;
}

/**
 * «جرد المخزون»: counters hear about their sheets in the portal (assigned,
 * returned); approvers hear about submitted sheets and managers about approved /
 * reversed ones in the ERP. Called by the controllers after the action
 * committed; fire-and-forget, never throws.
 */
@Injectable()
export class StockAuditNotifications {
  private readonly logger = new Logger(StockAuditNotifications.name);

  constructor(
    private readonly notifications: NotificationService,
    private readonly inventory: InventoryNotifications,
    private readonly dataSource: DataSource,
  ) {}

  private run(label: string, fn: () => Promise<void>): void {
    void fn().catch((err: Error) => this.logger.error(`${label}: ${err.message}`));
  }

  private async one(sql: string, params: unknown[]): Promise<Row | undefined> {
    return ((await this.dataSource.query(sql, params)) as Row[])[0];
  }

  private async sheet(id: string): Promise<Row | undefined> {
    return this.one(
      `SELECT s.id, s.sheet_number AS number, s.warehouse_name AS warehouse, s.branch_id AS branchId, s.status,
              s.audit_branch_id AS partId, s.counted_lines AS counted, s.lines_count AS total, s.variance_lines AS variances,
              s.shortage_value AS shortage, s.surplus_value AS surplus, s.net_value AS net, s.flagged_lines AS flagged,
              s.return_note AS returnNote, s.reversal_reason AS reason, s.adjustment_number AS adjustment,
              s.inventory_adjustment_id AS adjustmentId, a.audit_number AS auditNumber, a.title AS auditTitle,
              p.branch_name AS branch, p.supervisor_employee_id AS supervisorId
         FROM stock_audit_sheets s
         JOIN stock_audits a ON a.id = s.stock_audit_id
         JOIN stock_audit_branches p ON p.id = s.audit_branch_id
        WHERE s.id = ?`,
      [id],
    );
  }

  private async actorName(actor: AuditNotifyActor): Promise<string> {
    if (actor.employeeId) {
      const e = await this.one('SELECT name FROM employees WHERE id = ?', [actor.employeeId]);
      if (e?.name) return String(e.name);
    }
    if (actor.userId) return String((await this.one('SELECT full_name AS name FROM users WHERE id = ?', [actor.userId]))?.name ?? '');
    return '';
  }

  /** Newly assigned counters (per sheet) — each one is told in the portal. */
  assigned(list: { sheetId: string; employeeIds: string[] }[], actorUserId: string | undefined): void {
    this.run('stock_audit.assigned', async () => {
      const actor = await this.actorName({ userId: actorUserId });
      for (const { sheetId, employeeIds } of list) {
        if (!employeeIds.length) continue;
        const s = await this.sheet(sheetId);
        if (!s || !['pending', 'counting'].includes(s.status)) continue;
        for (const employeeId of employeeIds) {
          await this.notifications.emit(NotificationType.STOCK_AUDIT_ASSIGNED, {
            employeeId,
            employee: {
              severity: NotificationSeverity.INFO,
              title: 'تم تكليفك بجرد مخزن {warehouse}',
              body: 'الجرد {audit} — {title} · الورقة {number} · بواسطة {actor}',
              params: { warehouse: s.warehouse ?? '', audit: s.auditNumber, title: s.auditTitle ?? '', number: s.number, actor },
              link: PORTAL_SHEET(sheetId),
              entityType: 'stock_audit_sheet',
              entityId: sheetId,
              branchId: s.branchId ?? null,
              actorUserId: actorUserId ?? null,
            },
          });
        }
      }
    });
  }

  /** A new branch supervisor — they may count every sheet of the branch. */
  supervisor(partId: string, employeeId: string | null, actorUserId: string | undefined): void {
    if (!employeeId) return;
    this.run('stock_audit.supervisor', async () => {
      const p = await this.one(
        `SELECT p.id, p.branch_id AS branchId, p.branch_name AS branch, a.audit_number AS auditNumber, a.title AS auditTitle,
                (SELECT COUNT(*) FROM stock_audit_sheets s WHERE s.audit_branch_id = p.id AND s.status IN ('pending','counting') AND s.deleted_at IS NULL) AS openSheets
           FROM stock_audit_branches p JOIN stock_audits a ON a.id = p.stock_audit_id WHERE p.id = ?`,
        [partId],
      );
      if (!p || !Number(p.openSheets)) return;
      await this.notifications.emit(NotificationType.STOCK_AUDIT_ASSIGNED, {
        employeeId,
        employee: {
          severity: NotificationSeverity.INFO,
          title: 'تم تعيينك مشرفاً لجرد فرع {branch}',
          body: 'الجرد {audit} — {title} · {n} ورقة مفتوحة · بواسطة {actor}',
          params: { branch: p.branch ?? '', audit: p.auditNumber, title: p.auditTitle ?? '', n: Number(p.openSheets), actor: await this.actorName({ userId: actorUserId }) },
          link: '/audit',
          entityType: 'stock_audit_branch',
          entityId: partId,
          branchId: p.branchId ?? null,
          actorUserId: actorUserId ?? null,
        },
      });
    });
  }

  /** Sent back for a recount — every assignee and the branch supervisor. */
  returned(sheetId: string, actorUserId: string | undefined): void {
    this.run('stock_audit.returned', async () => {
      const s = await this.sheet(sheetId);
      if (!s) return;
      const assignees = (await this.dataSource.query(
        'SELECT employee_id AS id FROM stock_audit_assignees WHERE sheet_id = ? AND deleted_at IS NULL',
        [sheetId],
      )) as Row[];
      const recount = await this.one("SELECT COUNT(*) AS n FROM stock_audit_lines WHERE sheet_id = ? AND line_status = 'recount' AND deleted_at IS NULL", [sheetId]);
      const n = Number(recount?.n) || 0;
      const actor = await this.actorName({ userId: actorUserId });
      const ids = new Set<string>([...assignees.map((a) => String(a.id)), ...(s.supervisorId ? [String(s.supervisorId)] : [])]);
      for (const employeeId of ids) {
        await this.notifications.emit(NotificationType.STOCK_AUDIT_RETURNED, {
          employeeId,
          employee: {
            severity: NotificationSeverity.WARNING,
            title: 'أُرجعت ورقة جرد {warehouse} لإعادة العدّ',
            body: n ? '{n} صنف لإعادة العدّ · السبب: {note} · بواسطة {actor}' : 'السبب: {note} · بواسطة {actor}',
            params: { warehouse: s.warehouse ?? '', n, note: s.returnNote ?? '—', actor },
            link: PORTAL_SHEET(sheetId),
            entityType: 'stock_audit_sheet',
            entityId: sheetId,
            branchId: s.branchId ?? null,
            actorUserId: actorUserId ?? null,
          },
        });
      }
    });
  }

  /** Submitted (ERP or portal) — approvers of the branch. */
  submitted(sheetId: string, actor: AuditNotifyActor): void {
    this.run('stock_audit.submitted', async () => {
      const s = await this.sheet(sheetId);
      if (!s) return;
      await this.notifications.emit(NotificationType.STOCK_AUDIT_SUBMITTED, {
        branchIds: [s.branchId],
        excludeUserIds: [actor.userId],
        staff: {
          severity: NotificationSeverity.INFO,
          title: 'ورقة جرد {warehouse} بانتظار الاعتماد',
          body: '{number} · {branch} — {counted} من {total} صنف · {variances} صنف بها فروق · سلّمها {actor}',
          params: {
            warehouse: s.warehouse ?? '',
            number: s.number,
            branch: s.branch ?? '—',
            counted: Number(s.counted) || 0,
            total: Number(s.total) || 0,
            variances: Number(s.variances) || 0,
            actor: await this.actorName(actor),
          },
          link: ERP_SHEET(sheetId),
          entityType: 'stock_audit_sheet',
          entityId: sheetId,
          branchId: s.branchId ?? null,
          actorUserId: actor.userId ?? null,
        },
      });
    });
  }

  /** Approved — managers; the posted adjustment also raises its own event + stock check. */
  approved(sheetId: string, actorUserId: string | undefined): void {
    this.run('stock_audit.approved', async () => {
      const s = await this.sheet(sheetId);
      if (!s) return;
      await this.notifications.emit(NotificationType.STOCK_AUDIT_APPROVED, {
        branchIds: [s.branchId],
        excludeUserIds: [actorUserId],
        staff: {
          severity: Number(s.shortage) > 0 ? NotificationSeverity.WARNING : NotificationSeverity.SUCCESS,
          title: 'اعتماد جرد مخزن {warehouse}',
          body: s.adjustment
            ? '{number} — عجز {shortage} · زيادة {surplus} · الصافي {net} · التسوية {adjustment} · بواسطة {actor}'
            : '{number} — بدون فروق · بواسطة {actor}',
          params: {
            warehouse: s.warehouse ?? '',
            number: s.number,
            shortage: money(s.shortage),
            surplus: money(s.surplus),
            net: money(s.net),
            adjustment: s.adjustment ?? '',
            actor: await this.actorName({ userId: actorUserId }),
          },
          link: ERP_SHEET(sheetId),
          entityType: 'stock_audit_sheet',
          entityId: sheetId,
          branchId: s.branchId ?? null,
          actorUserId: actorUserId ?? null,
        },
      });
      if (s.adjustmentId) this.inventory.adjustment(String(s.adjustmentId), 'posted', actorUserId);
    });
  }

  reversed(sheetId: string, actorUserId: string | undefined): void {
    this.run('stock_audit.reversed', async () => {
      const s = await this.sheet(sheetId);
      if (!s) return;
      await this.notifications.emit(NotificationType.STOCK_AUDIT_REVERSED, {
        branchIds: [s.branchId],
        excludeUserIds: [actorUserId],
        staff: {
          severity: NotificationSeverity.DANGER,
          title: 'تم عكس جرد مخزن {warehouse}',
          body: '{number} · التسوية {adjustment} · السبب: {reason} · بواسطة {actor}',
          params: {
            warehouse: s.warehouse ?? '',
            number: s.number,
            adjustment: s.adjustment ?? '—',
            reason: s.reason ?? '—',
            actor: await this.actorName({ userId: actorUserId }),
          },
          link: ERP_SHEET(sheetId),
          entityType: 'stock_audit_sheet',
          entityId: sheetId,
          branchId: s.branchId ?? null,
          actorUserId: actorUserId ?? null,
        },
      });
      if (s.adjustmentId) this.inventory.adjustment(String(s.adjustmentId), 'reversed', actorUserId);
    });
  }
}
