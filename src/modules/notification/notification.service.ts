import {
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, FindOptionsWhere, In, IsNull, LessThan, MoreThan, Not, Repository } from 'typeorm';
import { paginate } from '../../common/utils/pagination.util';
import {
  ALL_BRANCHES_PERMISSION,
  SUPER_ADMIN_ROLE_CODE,
} from '../permissions/permissions.service';
import { Notification } from './entities/notification.entity';
import { NotificationSeverity, NotificationType } from './notification.enum';
import { NotificationQueryDto } from './dto/notification-query.dto';
import { notificationEventDef } from './notification.catalog';
import { NotificationRuleService } from './notification-rule.service';
import { WebPushService } from './web-push.service';
import { randomUUID } from 'crypto';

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

/** Whose inbox: an ERP user, or an employee of «بوابة الموظف». */
export type NotificationOwner = { userId: string } | { employeeId: string };

/** The text of one event, without its type (the rule decides who gets it). */
export type NotificationContent = Omit<NotificationPayload, 'type'>;

/**
 * One business event. The admin rule for `type` («إعدادات الإشعارات») decides
 * who receives it: permission holders, extra roles / users (optionally limited
 * to the event's branches) and/or the employee it is about.
 */
export interface NotificationEvent {
  /** The branches the event belongs to (the employee's branches). */
  branchIds?: (string | null | undefined)[] | null;
  /** The employee the event is about — the only employee who may receive it. */
  employeeId?: string | null;
  /** Usually the actor — don't notify someone about their own action. */
  excludeUserIds?: (string | null | undefined)[];
  /** Text for ERP users (omit = staff never get this event). */
  staff?: NotificationContent | null;
  /** Text for the employee's portal inbox (omit = the employee never gets it). */
  employee?: NotificationContent | null;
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
    private readonly rules: NotificationRuleService,
    private readonly push: WebPushService,
  ) {}

  // ── events (rule-driven) ─────────────────────────────

  /**
   * Deliver a business event according to its admin rule. Never throws.
   * The employee copy goes ONLY to `event.employeeId` (the request owner).
   */
  async emit(type: string, event: NotificationEvent): Promise<void> {
    try {
      const def = notificationEventDef(type);
      const rule = await this.rules.effective(type);
      if (!rule.enabled) return;
      if (event.staff && (!def || def.staffAudience)) {
        const users = await this.rules.staffRecipients(type, rule, event.branchIds ?? null);
        const exclude = new Set(event.excludeUserIds?.filter(Boolean) ?? []);
        await this.notifyUsers(
          users.filter((u) => !exclude.has(u)),
          { ...event.staff, type },
        );
      }
      if (event.employee && event.employeeId && rule.notifyEmployee && (!def || def.employeeAudience)) {
        await this.notifyEmployee(event.employeeId, { ...event.employee, type });
      }
    } catch (err) {
      this.logger.error(`emit failed (${type}): ${(err as Error).message}`);
    }
  }

  /**
   * A daily digest computed per branch. Users who see every branch get the
   * `combined` text once; branch-limited users get one text per branch they
   * see (only branches with something to report). Rule-driven, never throws.
   * `dedupeKey` (e.g. `daily.summary:2026-12-04`) keeps a re-run from repeating it.
   */
  async emitDigest(
    type: string,
    digest: { combined: NotificationContent | null; perBranch: Map<string, NotificationContent>; dedupeKey: string },
  ): Promise<number> {
    try {
      const rule = await this.rules.effective(type);
      if (!rule.enabled) return 0;
      const users = await this.rules.staffRecipients(type, rule, null);
      if (!users.length) return 0;
      if (!rule.branchScoped) {
        return digest.combined ? this.notifyUsers(users, { ...digest.combined, type, dedupeKey: digest.dedupeKey }) : 0;
      }
      const access = await this.rules.branchAccess(users);
      let sent = 0;
      const everyBranch = users.filter((u) => access.get(u)?.all);
      if (digest.combined && everyBranch.length) sent += await this.notifyUsers(everyBranch, { ...digest.combined, type, dedupeKey: digest.dedupeKey });
      for (const [branchId, content] of digest.perBranch) {
        const who = users.filter((u) => !access.get(u)?.all && access.get(u)?.branches.includes(branchId));
        if (who.length) sent += await this.notifyUsers(who, { ...content, type, branchId, dedupeKey: `${digest.dedupeKey}:${branchId}` });
      }
      return sent;
    } catch (err) {
      this.logger.error(`emitDigest failed (${type}): ${(err as Error).message}`);
      return 0;
    }
  }

  /** Deliver to one employee's portal inbox. */
  async notifyEmployee(employeeId: string, payload: NotificationPayload): Promise<number> {
    try {
      const id = randomUUID();
      const res = await this.repo
        .createQueryBuilder()
        .insert()
        .into(Notification)
        .values({ ...this.row(payload), id, userId: null, employeeId })
        .orIgnore()
        .execute();
      const n = (res.raw as { affectedRows?: number })?.affectedRows ?? 1;
      if (n > 0) this.pushOut(payload, [{ id, employeeId }]);
      return n;
    } catch (err) {
      this.logger.error(`notifyEmployee failed (${payload.type}): ${(err as Error).message}`);
      return 0;
    }
  }

  private async existing<T extends { id: string }>(rows: T[]): Promise<T[]> {
    const found = new Set((await this.repo.find({ select: { id: true }, where: { id: In(rows.map((r) => r.id)) } })).map((r) => r.id));
    return rows.filter((r) => found.has(r.id));
  }

  /** Web Push copy of freshly written rows (closed tabs / portal app). */
  private pushOut(payload: NotificationPayload, rows: { id: string; userId?: string; employeeId?: string }[]): void {
    const byOwner = new Map(rows.map((r) => [r.userId ?? `e:${r.employeeId}`, r.id]));
    this.push.deliver(
      { userIds: rows.flatMap((r) => (r.userId ? [r.userId] : [])), employeeIds: rows.flatMap((r) => (r.employeeId ? [r.employeeId] : [])) },
      (owner) => {
        const id = byOwner.get(owner.userId ?? `e:${owner.employeeId}`);
        if (!id) return null;
        return { id, type: String(payload.type), title: payload.title, body: payload.body, params: payload.params, link: payload.link, severity: payload.severity };
      },
    );
  }

  private row(payload: NotificationPayload) {
    return {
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
    };
  }

  // ── delivery ─────────────────────────────────────────

  /** Deliver to explicit users. Returns how many rows were written. */
  async notifyUsers(
    userIds: (string | null | undefined)[],
    payload: NotificationPayload,
  ): Promise<number> {
    try {
      const ids = [...new Set(userIds.filter((x): x is string => !!x))];
      if (!ids.length) return 0;
      const rows = ids.map((userId) => ({ ...this.row(payload), id: randomUUID(), userId, employeeId: null }));
      // orIgnore → a repeated dedupeKey for the same user is silently skipped.
      const res = await this.repo
        .createQueryBuilder()
        .insert()
        .into(Notification)
        .values(rows)
        .orIgnore()
        .execute();
      const written = (res.raw as { affectedRows?: number })?.affectedRows ?? rows.length;
      // a repeated dedupeKey was skipped → push only the rows that were written
      const kept = written === rows.length ? rows : await this.existing(rows);
      if (kept.length) this.pushOut(payload, kept.map((r) => ({ id: r.id, userId: r.userId })));
      return written;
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

  // ── inbox (an ERP user's or an employee's own) ───────

  /** Rows of this owner only — never another user's / employee's. */
  private own(owner: NotificationOwner, extra: FindOptionsWhere<Notification> = {}): FindOptionsWhere<Notification> {
    return 'userId' in owner
      ? { ...extra, userId: owner.userId }
      : { ...extra, employeeId: owner.employeeId };
  }

  private assertOwner(owner: NotificationOwner) {
    const id = 'userId' in owner ? owner.userId : owner.employeeId;
    if (!id) throw new NotFoundException('لم يتم العثور على الإشعار');
  }

  async findMine(owner: NotificationOwner, q: NotificationQueryDto) {
    this.assertOwner(owner);
    const where = this.own(owner, q.unreadOnly ? { readAt: IsNull() } : {});
    const [items, total] = await this.repo.findAndCount({
      where,
      order: { createdAt: 'DESC' },
      skip: (q.page - 1) * q.perPage,
      take: q.perPage,
    });
    return paginate(items, total, q.page, q.perPage);
  }

  /**
   * Live updates for the bell / toast / desktop alert: the unread count plus the
   * unread notifications created after `after` (the cursor from the previous
   * call). The first call (no cursor) returns no items — only a cursor — so old
   * notifications never pop up again. Clients de-duplicate by id.
   */
  async poll(owner: NotificationOwner, after?: string | null) {
    this.assertOwner(owner);
    const count = await this.repo.count({ where: this.own(owner, { readAt: IsNull() }) });
    // The cursor is the DB's own microsecond timestamp (no JS Date round-trip,
    // which would cut it to milliseconds and return the newest row again).
    const fmt = "DATE_FORMAT(%s, '%Y-%m-%dT%H:%i:%s.%f')";
    let since: string | Date | null = null;
    if (after && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}$/.test(after)) since = after;
    else if (after && !Number.isNaN(new Date(after).getTime())) since = new Date(after); // older clients
    if (!since) {
      const [{ now }] = (await this.dataSource.query(`SELECT ${fmt.replace('%s', 'CURRENT_TIMESTAMP(6)')} AS now`)) as { now: string }[];
      return { count, items: [] as Notification[], cursor: now };
    }
    const items = await this.repo.find({
      where: this.own(owner, { readAt: IsNull(), createdAt: MoreThan(since as Date) }),
      order: { createdAt: 'ASC' },
      take: 20,
    });
    if (!items.length) {
      return { count, items, cursor: typeof since === 'string' ? since : after! };
    }
    const [{ last }] = (await this.dataSource.query(
      `SELECT ${fmt.replace('%s', 'MAX(created_at)')} AS last FROM notifications WHERE id IN (${items.map(() => '?').join(',')})`,
      items.map((n) => n.id),
    )) as { last: string }[];
    return { count, items, cursor: last };
  }

  async unreadCount(owner: NotificationOwner) {
    this.assertOwner(owner);
    return {
      count: await this.repo.count({ where: this.own(owner, { readAt: IsNull() }) }),
    };
  }

  async markRead(owner: NotificationOwner, id: string) {
    this.assertOwner(owner);
    const n = await this.repo.findOne({ where: this.own(owner, { id }) });
    if (!n) throw new NotFoundException('لم يتم العثور على الإشعار');
    if (!n.readAt) {
      n.readAt = new Date();
      await this.repo.save(n);
    }
    return n;
  }

  async markAllRead(owner: NotificationOwner) {
    this.assertOwner(owner);
    const res = await this.repo.update(this.own(owner, { readAt: IsNull() }), {
      readAt: new Date(),
    });
    return { updated: res.affected ?? 0 };
  }

  async remove(owner: NotificationOwner, id: string) {
    this.assertOwner(owner);
    const res = await this.repo.delete(this.own(owner, { id }));
    if (!res.affected) throw new NotFoundException('لم يتم العثور على الإشعار');
    return { id };
  }

  async removeRead(owner: NotificationOwner) {
    this.assertOwner(owner);
    const res = await this.repo.delete(this.own(owner, { readAt: Not(IsNull()) }));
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
