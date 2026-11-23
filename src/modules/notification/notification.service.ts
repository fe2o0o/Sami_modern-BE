import {
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, IsNull, LessThan, Not, Repository } from 'typeorm';
import { paginate } from '../../common/utils/pagination.util';
import {
  ALL_BRANCHES_PERMISSION,
  SUPER_ADMIN_ROLE_CODE,
} from '../permissions/permissions.service';
import { Notification } from './entities/notification.entity';
import { NotificationSeverity, NotificationType } from './notification.enum';
import { NotificationQueryDto } from './dto/notification-query.dto';

/** What to deliver — the recipients are chosen by the notify* method. */
export interface NotificationPayload {
  type: NotificationType | string;
  /** Arabic source text, may contain `{placeholders}` filled from `params`. */
  title: string;
  body?: string | null;
  params?: Record<string, string | number> | null;
  severity?: NotificationSeverity;
  /** FE route to open on click. */
  link?: string | null;
  entityType?: string | null;
  entityId?: string | null;
  branchId?: string | null;
  actorUserId?: string | null;
  /** Same key is delivered at most once per user (scheduled checks). */
  dedupeKey?: string | null;
}

export interface PermissionAudience {
  /** The user needs ANY of these permission keys (super-admins always qualify). */
  permissions: string[];
  /**
   * The branches the event belongs to. A user qualifies when they see every
   * branch (super-admin / `all_branches.view`) or are assigned one of these.
   * null / empty = not branch-bound → every holder of the permission.
   */
  branchIds?: (string | null | undefined)[] | null;
  /** Usually the actor — don't notify someone about their own action. */
  excludeUserIds?: (string | null | undefined)[];
}

/** Read rows older than this are purged; unread rows are kept longer. */
const READ_RETENTION_DAYS = 90;
const UNREAD_RETENTION_DAYS = 365;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * In-app notifications: fan-out to recipient users (by id or by permission +
 * branch), plus the per-user inbox API (list / unread count / mark read).
 *
 * Producers call `notifyUsers` / `notifyByPermission` AFTER their own work is
 * saved. Delivery never throws — a notification failure must not fail the
 * business operation that triggered it.
 */
@Injectable()
export class NotificationService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(NotificationService.name);
  private purgeTimer: NodeJS.Timeout | null = null;

  constructor(
    @InjectRepository(Notification)
    private readonly repo: Repository<Notification>,
    private readonly dataSource: DataSource,
  ) {}

  // ── delivery ─────────────────────────────────────────

  /** Deliver to explicit users. Returns how many rows were written. */
  async notifyUsers(
    userIds: (string | null | undefined)[],
    payload: NotificationPayload,
  ): Promise<number> {
    try {
      const ids = [...new Set(userIds.filter((x): x is string => !!x))];
      if (!ids.length) return 0;
      const rows = ids.map((userId) => ({
        userId,
        type: payload.type,
        severity: payload.severity ?? NotificationSeverity.INFO,
        title: payload.title,
        body: payload.body ?? null,
        params: payload.params ?? null,
        link: payload.link ?? null,
        entityType: payload.entityType ?? null,
        entityId: payload.entityId ?? null,
        branchId: payload.branchId ?? null,
        actorUserId: payload.actorUserId ?? null,
        dedupeKey: payload.dedupeKey ?? null,
      }));
      // orIgnore → a repeated dedupeKey for the same user is silently skipped.
      const res = await this.repo
        .createQueryBuilder()
        .insert()
        .into(Notification)
        .values(rows)
        .orIgnore()
        .execute();
      return (
        (res.raw as { affectedRows?: number })?.affectedRows ?? rows.length
      );
    } catch (err) {
      this.logger.error(
        `notifyUsers failed (${payload.type}): ${(err as Error).message}`,
      );
      return 0;
    }
  }

  /** Deliver to every active user who holds one of the permissions and sees the branch. */
  async notifyByPermission(
    audience: PermissionAudience,
    payload: NotificationPayload,
  ): Promise<number> {
    try {
      const users = await this.resolveRecipients(audience);
      const exclude = new Set(audience.excludeUserIds?.filter(Boolean) ?? []);
      return await this.notifyUsers(
        users.filter((u) => !exclude.has(u)),
        payload,
      );
    } catch (err) {
      this.logger.error(
        `notifyByPermission failed (${payload.type}): ${(err as Error).message}`,
      );
      return 0;
    }
  }

  /** Active users holding ANY of the permissions and allowed to see the branch(es). */
  async resolveRecipients(audience: PermissionAudience): Promise<string[]> {
    const perms = [...new Set(audience.permissions)];
    const branches = [
      ...new Set((audience.branchIds ?? []).filter((b): b is string => !!b)),
    ];
    if (!perms.length) return [];

    const params: unknown[] = [SUPER_ADMIN_ROLE_CODE, perms];
    let branchSql = '';
    if (branches.length) {
      branchSql = `AND (
          r.code = ?
          OR EXISTS (SELECT 1 FROM role_permissions rb WHERE rb.role_id = u.role_id AND rb.permission_key = ?)
          OR EXISTS (SELECT 1 FROM user_branches ub WHERE ub.user_id = u.id AND ub.branch_id IN (?))
        )`;
      params.push(SUPER_ADMIN_ROLE_CODE, ALL_BRANCHES_PERMISSION, branches);
    }
    const rows: { id: string }[] = await this.dataSource.query(
      `SELECT u.id FROM users u
         INNER JOIN roles r ON r.id = u.role_id
        WHERE u.deleted_at IS NULL AND u.is_active = 1 AND u.is_locked = 0
          AND (r.code = ? OR EXISTS (SELECT 1 FROM role_permissions rp WHERE rp.role_id = u.role_id AND rp.permission_key IN (?)))
          ${branchSql}`,
      params,
    );
    return rows.map((r) => r.id);
  }

  // ── inbox (current user) ─────────────────────────────

  async findMine(userId: string, q: NotificationQueryDto) {
    const where = q.unreadOnly ? { userId, readAt: IsNull() } : { userId };
    const [items, total] = await this.repo.findAndCount({
      where,
      order: { createdAt: 'DESC' },
      skip: (q.page - 1) * q.perPage,
      take: q.perPage,
    });
    return paginate(items, total, q.page, q.perPage);
  }

  async unreadCount(userId: string) {
    return {
      count: await this.repo.count({ where: { userId, readAt: IsNull() } }),
    };
  }

  async markRead(userId: string, id: string) {
    const n = await this.repo.findOne({ where: { id, userId } });
    if (!n) throw new NotFoundException('لم يتم العثور على الإشعار');
    if (!n.readAt) {
      n.readAt = new Date();
      await this.repo.save(n);
    }
    return n;
  }

  async markAllRead(userId: string) {
    const res = await this.repo.update(
      { userId, readAt: IsNull() },
      { readAt: new Date() },
    );
    return { updated: res.affected ?? 0 };
  }

  async remove(userId: string, id: string) {
    const res = await this.repo.delete({ id, userId });
    if (!res.affected) throw new NotFoundException('لم يتم العثور على الإشعار');
    return { id };
  }

  async removeRead(userId: string) {
    const res = await this.repo.delete({ userId, readAt: Not(IsNull()) });
    return { deleted: res.affected ?? 0 };
  }

  // ── retention ────────────────────────────────────────

  async purgeOld(): Promise<void> {
    try {
      const now = Date.now();
      await this.repo.delete({
        readAt: Not(IsNull()),
        createdAt: LessThan(new Date(now - READ_RETENTION_DAYS * DAY_MS)),
      });
      await this.repo.delete({
        createdAt: LessThan(new Date(now - UNREAD_RETENTION_DAYS * DAY_MS)),
      });
    } catch (err) {
      this.logger.warn(`purge failed: ${(err as Error).message}`);
    }
  }

  onApplicationBootstrap() {
    void this.purgeOld();
    this.purgeTimer = setInterval(() => void this.purgeOld(), DAY_MS);
    this.purgeTimer.unref();
  }

  onApplicationShutdown() {
    if (this.purgeTimer) clearInterval(this.purgeTimer);
  }
}
