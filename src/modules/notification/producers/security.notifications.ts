import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { NotificationService } from '../notification.service';
import { NotificationSeverity, NotificationType } from '../notification.enum';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- raw SQL rows
type Row = Record<string, any>;

/**
 * Users and roles: new user, lock / unlock, activate / deactivate, password
 * reset by an administrator, and role permissions changed. Not branch-bound.
 * Fire-and-forget; recipients = the admin's rule.
 */
@Injectable()
export class SecurityNotifications {
  private readonly logger = new Logger(SecurityNotifications.name);

  constructor(
    private readonly notifications: NotificationService,
    private readonly dataSource: DataSource,
  ) {}

  private run(label: string, fn: () => Promise<void>): void {
    void fn().catch((err: Error) => this.logger.error(`${label}: ${err.message}`));
  }

  private async one(sql: string, params: unknown[]): Promise<Row | undefined> {
    return ((await this.dataSource.query(sql, params)) as Row[])[0];
  }

  private async userName(id: string | null | undefined): Promise<string> {
    if (!id) return '';
    return String((await this.one('SELECT full_name AS name FROM users WHERE id = ?', [id]))?.name ?? '');
  }

  private user(id: string) {
    return this.one(
      `SELECT u.full_name AS name, u.username, u.is_locked AS locked, u.is_active AS active, r.name AS role
         FROM users u LEFT JOIN roles r ON r.id = u.role_id WHERE u.id = ?`,
      [id],
    );
  }

  userEvent(userId: string, event: 'created' | 'lock' | 'active' | 'password', actorId: string | null | undefined): void {
    this.run(`user.${event}`, async () => {
      const u = await this.user(userId);
      if (!u) return;
      const locked = Number(u.locked) === 1;
      const active = Number(u.active) === 1;
      const text = {
        created: { type: NotificationType.USER_CREATED, severity: NotificationSeverity.INFO, title: 'مستخدم جديد: {name}', body: 'اسم الدخول {username} · الدور {role} · بواسطة {actor}' },
        lock: locked
          ? { type: NotificationType.USER_LOCK_CHANGED, severity: NotificationSeverity.WARNING, title: 'قفل حساب المستخدم {name}', body: 'لن يستطيع الدخول حتى يُلغى القفل · بواسطة {actor}' }
          : { type: NotificationType.USER_LOCK_CHANGED, severity: NotificationSeverity.INFO, title: 'إلغاء قفل حساب المستخدم {name}', body: 'يمكنه الدخول مرة أخرى · بواسطة {actor}' },
        active: active
          ? { type: NotificationType.USER_ACTIVE_CHANGED, severity: NotificationSeverity.INFO, title: 'تفعيل المستخدم {name}', body: 'اسم الدخول {username} · بواسطة {actor}' }
          : { type: NotificationType.USER_ACTIVE_CHANGED, severity: NotificationSeverity.WARNING, title: 'تعطيل المستخدم {name}', body: 'اسم الدخول {username} · بواسطة {actor}' },
        password: { type: NotificationType.USER_PASSWORD_RESET, severity: NotificationSeverity.WARNING, title: 'إعادة تعيين كلمة مرور {name}', body: 'اسم الدخول {username} · بواسطة {actor}' },
      }[event];
      await this.notifications.emit(text.type, {
        excludeUserIds: [actorId, userId],
        staff: {
          severity: text.severity,
          title: text.title,
          body: text.body,
          params: { name: u.name ?? '', username: u.username ?? '', role: u.role ?? '—', actor: await this.userName(actorId) },
          link: '/app/settings/users',
          entityType: 'user',
          entityId: userId,
          actorUserId: actorId ?? null,
        },
      });
    });
  }

  rolePermissionsChanged(roleId: string, actorId: string | null | undefined): void {
    this.run('role.permissions', async () => {
      const r = await this.one(
        `SELECT r.name, (SELECT COUNT(*) FROM role_permissions rp WHERE rp.role_id = r.id) AS perms,
                (SELECT COUNT(*) FROM users u WHERE u.role_id = r.id AND u.deleted_at IS NULL) AS users
           FROM roles r WHERE r.id = ?`,
        [roleId],
      );
      if (!r) return;
      await this.notifications.emit(NotificationType.ROLE_PERMISSIONS_CHANGED, {
        excludeUserIds: [actorId],
        staff: {
          severity: NotificationSeverity.WARNING,
          title: 'تعديل صلاحيات الدور {role}',
          body: '{perms} صلاحية · {users} مستخدم على هذا الدور · بواسطة {actor}',
          params: { role: r.name, perms: Number(r.perms) || 0, users: Number(r.users) || 0, actor: await this.userName(actorId) },
          link: `/app/settings/roles/${roleId}`,
          entityType: 'role',
          entityId: roleId,
          actorUserId: actorId ?? null,
        },
      });
    });
  }
}
