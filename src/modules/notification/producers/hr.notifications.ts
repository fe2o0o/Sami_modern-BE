import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { NotificationService } from '../notification.service';
import { NotificationSeverity, NotificationType } from '../notification.enum';
import { HrRequestStatus, LeaveRequestStatus, PERMISSION_TYPE_LABELS } from '../../attendance/attendance.enum';
import type { LeaveRequest } from '../../attendance/entities/leave-request.entity';
import type { AttendancePermission } from '../../attendance/entities/attendance-permission.entity';
import { HrRequest } from '../../attendance/entities/hr-request.entity';

/** ERP pages (staff) and «بوابة الموظف» pages (employee) the notifications open. */
const ERP = { leave: '/app/hr/leaves', permission: '/app/hr/permissions', request: '/app/hr/requests' };
const PORTAL = { leave: '/leave', permission: '/permissions', request: '/requests' };

type Decision = 'approved' | 'rejected' | 'cancelled';

const SEVERITY: Record<Decision | 'done' | 'in_progress', NotificationSeverity> = {
  approved: NotificationSeverity.SUCCESS,
  done: NotificationSeverity.SUCCESS,
  rejected: NotificationSeverity.DANGER,
  cancelled: NotificationSeverity.WARNING,
  in_progress: NotificationSeverity.INFO,
};

/**
 * Every HR notification (leave, work permission, employee request) — the text
 * for staff and for the employee in one place. Who actually receives each one
 * is the admin's rule («إعدادات الإشعارات»); the employee copy only ever goes
 * to the employee the request belongs to.
 *
 * Texts are Arabic source keys with {placeholders}; params named `*Label` are
 * translated by the clients too. Fire-and-forget: never throws.
 */
@Injectable()
export class HrNotifications {
  constructor(
    private readonly notifications: NotificationService,
    private readonly dataSource: DataSource,
  ) {}

  private async employee(employeeId: string): Promise<{ name: string; branchIds: string[] }> {
    try {
      const [emp, rows] = await Promise.all([
        this.dataSource.query('SELECT name FROM employees WHERE id = ?', [employeeId]) as Promise<{ name: string }[]>,
        this.dataSource.query('SELECT branch_id AS branchId FROM employee_branches WHERE employee_id = ?', [employeeId]) as Promise<{ branchId: string }[]>,
      ]);
      return { name: emp[0]?.name ?? '', branchIds: rows.map((r) => r.branchId) };
    } catch {
      return { name: '', branchIds: [] };
    }
  }

  private async userName(userId: string | null | undefined): Promise<string> {
    if (!userId) return '';
    try {
      const rows: { name: string }[] = await this.dataSource.query('SELECT full_name AS name FROM users WHERE id = ?', [userId]);
      return rows[0]?.name ?? '';
    } catch {
      return '';
    }
  }

  private run(p: Promise<void>): void {
    void p.catch(() => undefined);
  }

  // ── leave ───────────────────────────────────────────

  private leaveParams(l: LeaveRequest, name: string) {
    return { name, type: l.leaveTypeName ?? '', days: Number(l.days), from: String(l.fromDate), to: String(l.toDate) };
  }

  /** «طلب إجازة جديد» → approvers (not the HR user who entered it). */
  leaveCreated(l: LeaveRequest, actorUserId: string | null): void {
    this.run(
      (async () => {
        const emp = await this.employee(l.employeeId);
        await this.notifications.emit(NotificationType.LEAVE_REQUEST_CREATED, {
          branchIds: emp.branchIds,
          employeeId: l.employeeId,
          excludeUserIds: [actorUserId],
          staff: {
            title: 'طلب إجازة جديد من {name}',
            body: '{type} — {days} يوم من {from} إلى {to}',
            params: this.leaveParams(l, emp.name),
            link: ERP.leave,
            entityType: 'leave_request',
            entityId: l.id,
            actorUserId,
          },
        });
      })(),
    );
  }

  leaveWithdrawn(l: LeaveRequest): void {
    this.run(
      (async () => {
        const emp = await this.employee(l.employeeId);
        await this.notifications.emit(NotificationType.LEAVE_REQUEST_WITHDRAWN, {
          branchIds: emp.branchIds,
          employeeId: l.employeeId,
          staff: {
            title: 'سحب {name} طلب الإجازة',
            body: '{type} — {days} يوم من {from} إلى {to}',
            params: this.leaveParams(l, emp.name),
            severity: NotificationSeverity.WARNING,
            link: ERP.leave,
            entityType: 'leave_request',
            entityId: l.id,
          },
        });
      })(),
    );
  }

  /** Approved / rejected / cancelled by HR → the employee (and staff if the admin wants). */
  leaveDecided(l: LeaveRequest, actorUserId: string | null | undefined): void {
    const d = decisionOf(l.status);
    if (!d) return;
    this.run(
      (async () => {
        const [emp, actorName] = await Promise.all([this.employee(l.employeeId), this.userName(actorUserId)]);
        const params = { ...this.leaveParams(l, emp.name), note: l.decisionNote ?? '', actor: actorName };
        const note = l.decisionNote ? ' — {note}' : '';
        await this.notifications.emit(NotificationType.LEAVE_REQUEST_DECIDED, {
          branchIds: emp.branchIds,
          employeeId: l.employeeId,
          excludeUserIds: [actorUserId],
          staff: {
            title: { approved: 'تمت الموافقة على إجازة {name}', rejected: 'تم رفض إجازة {name}', cancelled: 'تم إلغاء إجازة {name}' }[d],
            body: (actorName ? '{type} من {from} إلى {to} — بواسطة {actor}' : '{type} من {from} إلى {to}') + note,
            params,
            severity: SEVERITY[d],
            link: ERP.leave,
            entityType: 'leave_request',
            entityId: l.id,
            actorUserId: actorUserId ?? null,
          },
          employee: {
            title: { approved: 'تمت الموافقة على طلب إجازتك', rejected: 'تم رفض طلب إجازتك', cancelled: 'تم إلغاء إجازتك' }[d],
            body: '{type} — {days} يوم من {from} إلى {to}' + note,
            params,
            severity: SEVERITY[d],
            link: PORTAL.leave,
            entityType: 'leave_request',
            entityId: l.id,
          },
        });
      })(),
    );
  }

  // ── work permissions ────────────────────────────────

  private permissionParams(p: AttendancePermission, name: string) {
    return {
      name,
      typeLabel: PERMISSION_TYPE_LABELS[p.permissionType] ?? p.permissionType,
      date: String(p.permissionDate),
      from: (p.fromTime ?? '').slice(0, 5),
      to: (p.toTime ?? '').slice(0, 5),
    };
  }

  private permissionBody(p: AttendancePermission): string {
    return p.fullDay || !p.fromTime ? '{typeLabel} — يوم {date}' : '{typeLabel} — {date} من {from} إلى {to}';
  }

  permissionCreated(p: AttendancePermission, actorUserId: string | null): void {
    this.run(
      (async () => {
        const emp = await this.employee(p.employeeId);
        await this.notifications.emit(NotificationType.WORK_PERMISSION_CREATED, {
          branchIds: emp.branchIds,
          employeeId: p.employeeId,
          excludeUserIds: [actorUserId],
          staff: {
            title: 'طلب إذن جديد من {name}',
            body: this.permissionBody(p),
            params: this.permissionParams(p, emp.name),
            link: ERP.permission,
            entityType: 'work_permission',
            entityId: p.id,
            actorUserId,
          },
        });
      })(),
    );
  }

  permissionWithdrawn(p: AttendancePermission): void {
    this.run(
      (async () => {
        const emp = await this.employee(p.employeeId);
        await this.notifications.emit(NotificationType.WORK_PERMISSION_WITHDRAWN, {
          branchIds: emp.branchIds,
          employeeId: p.employeeId,
          staff: {
            title: 'سحب {name} طلب الإذن',
            body: this.permissionBody(p),
            params: this.permissionParams(p, emp.name),
            severity: NotificationSeverity.WARNING,
            link: ERP.permission,
            entityType: 'work_permission',
            entityId: p.id,
          },
        });
      })(),
    );
  }

  permissionDecided(p: AttendancePermission, actorUserId: string | null | undefined): void {
    const d = decisionOf(p.status);
    if (!d) return;
    this.run(
      (async () => {
        const [emp, actorName] = await Promise.all([this.employee(p.employeeId), this.userName(actorUserId)]);
        const params = { ...this.permissionParams(p, emp.name), note: p.decisionNote ?? '', actor: actorName };
        const note = p.decisionNote ? ' — {note}' : '';
        await this.notifications.emit(NotificationType.WORK_PERMISSION_DECIDED, {
          branchIds: emp.branchIds,
          employeeId: p.employeeId,
          excludeUserIds: [actorUserId],
          staff: {
            title: { approved: 'تمت الموافقة على إذن {name}', rejected: 'تم رفض إذن {name}', cancelled: 'تم إلغاء إذن {name}' }[d],
            body: this.permissionBody(p) + (actorName ? ' — بواسطة {actor}' : '') + note,
            params,
            severity: SEVERITY[d],
            link: ERP.permission,
            entityType: 'work_permission',
            entityId: p.id,
            actorUserId: actorUserId ?? null,
          },
          employee: {
            title: { approved: 'تمت الموافقة على طلب الإذن', rejected: 'تم رفض طلب الإذن', cancelled: 'تم إلغاء الإذن' }[d],
            body: this.permissionBody(p) + note,
            params,
            severity: SEVERITY[d],
            link: PORTAL.permission,
            entityType: 'work_permission',
            entityId: p.id,
          },
        });
      })(),
    );
  }

  // ── employee requests ───────────────────────────────

  hrRequestCreated(r: HrRequest): void {
    this.run(
      (async () => {
        const emp = await this.employee(r.employeeId);
        await this.notifications.emit(NotificationType.HR_REQUEST_CREATED, {
          branchIds: emp.branchIds,
          employeeId: r.employeeId,
          staff: {
            title: 'طلب جديد من {name}',
            body: '{subject}',
            params: { name: emp.name, subject: r.subject },
            link: ERP.request,
            entityType: 'hr_request',
            entityId: r.id,
          },
        });
      })(),
    );
  }

  hrRequestWithdrawn(r: HrRequest): void {
    this.run(
      (async () => {
        const emp = await this.employee(r.employeeId);
        await this.notifications.emit(NotificationType.HR_REQUEST_WITHDRAWN, {
          branchIds: emp.branchIds,
          employeeId: r.employeeId,
          staff: {
            title: 'سحب {name} طلبه',
            body: '{subject}',
            params: { name: emp.name, subject: r.subject },
            severity: NotificationSeverity.WARNING,
            link: ERP.request,
            entityType: 'hr_request',
            entityId: r.id,
          },
        });
      })(),
    );
  }

  /** Status / reply changed (incl. advance approved, paid or cancelled) → the employee. */
  hrRequestUpdated(r: HrRequest, actorUserId: string | null | undefined): void {
    const s = r.status;
    if (![HrRequestStatus.IN_PROGRESS, HrRequestStatus.DONE, HrRequestStatus.REJECTED].includes(s)) return;
    const key = s === HrRequestStatus.DONE ? 'done' : s === HrRequestStatus.REJECTED ? 'rejected' : 'in_progress';
    this.run(
      (async () => {
        const [emp, actorName] = await Promise.all([this.employee(r.employeeId), this.userName(actorUserId)]);
        const params = { name: emp.name, subject: r.subject, reply: r.reply ?? '', actor: actorName };
        await this.notifications.emit(NotificationType.HR_REQUEST_UPDATED, {
          branchIds: emp.branchIds,
          employeeId: r.employeeId,
          excludeUserIds: [actorUserId],
          staff: {
            title: { done: 'تم تنفيذ طلب {name}', rejected: 'تم رفض طلب {name}', in_progress: 'طلب {name} قيد التنفيذ' }[key],
            body: '«{subject}»' + (actorName ? ' — بواسطة {actor}' : ''),
            params,
            severity: SEVERITY[key],
            link: ERP.request,
            entityType: 'hr_request',
            entityId: r.id,
            actorUserId: actorUserId ?? null,
          },
          employee: {
            title: { done: 'تم تنفيذ طلبك «{subject}»', rejected: 'تم رفض طلبك «{subject}»', in_progress: 'طلبك «{subject}» قيد التنفيذ' }[key],
            body: r.reply ? '{reply}' : null,
            params,
            severity: SEVERITY[key],
            link: PORTAL.request,
            entityType: 'hr_request',
            entityId: r.id,
          },
        });
      })(),
    );
  }

  /** An advance was paid / cancelled → tell the employee about the portal request it closed. */
  advanceRequestClosed(advanceId: string, actorUserId: string | null | undefined): void {
    this.run(
      (async () => {
        const rows = await this.dataSource.getRepository(HrRequest).find({ where: { advanceId } });
        // only the request this very action closed (not one closed earlier by hand)
        const recent = Date.now() - 5 * 60 * 1000;
        for (const r of rows) if (r.handledAt && new Date(r.handledAt).getTime() >= recent) this.hrRequestUpdated(r, actorUserId);
      })(),
    );
  }
}

function decisionOf(status: LeaveRequestStatus): Decision | null {
  if (status === LeaveRequestStatus.APPROVED) return 'approved';
  if (status === LeaveRequestStatus.REJECTED) return 'rejected';
  if (status === LeaveRequestStatus.CANCELLED) return 'cancelled';
  return null;
}
