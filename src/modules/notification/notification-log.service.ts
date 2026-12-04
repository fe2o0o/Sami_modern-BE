import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { paginate } from '../../common/utils/pagination.util';
import { NOTIFICATION_CATALOG, NOTIFICATION_GROUPS, NOTIFICATION_MODULES } from './notification.catalog';
import { NotificationLogQueryDto } from './dto/notification-log.dto';

interface LogRow {
  id: string;
  type: string;
  severity: string;
  title: string;
  body: string | null;
  params: string | Record<string, unknown> | null;
  link: string | null;
  entityType: string | null;
  entityId: string | null;
  readAt: Date | null;
  createdAt: Date;
  userId: string | null;
  employeeId: string | null;
  userName: string | null;
  username: string | null;
  employeeName: string | null;
  employeeCode: string | null;
  actorName: string | null;
}

const TYPE_MODULE = new Map(
  NOTIFICATION_CATALOG.map((d) => [d.type as string, NOTIFICATION_GROUPS.find((g) => g.group === d.group)?.module ?? null]),
);

/**
 * «سجل الإشعارات» — every notification delivered to anyone (users and portal
 * employees), read-only, for administrators (`notification_log.view`).
 */
@Injectable()
export class NotificationLogService {
  constructor(private readonly dataSource: DataSource) {}

  private where(q: NotificationLogQueryDto, params: unknown[]): string {
    const w: string[] = ['1 = 1'];
    if (q.type) {
      w.push('n.type = ?');
      params.push(q.type);
    } else if (q.module) {
      const types = [...TYPE_MODULE.entries()].filter(([, m]) => m === q.module).map(([t]) => t);
      if (!types.length) w.push('1 = 0');
      else {
        w.push('n.type IN (?)');
        params.push(types);
      }
    }
    if (q.recipientKind === 'user') w.push('n.user_id IS NOT NULL');
    if (q.recipientKind === 'employee') w.push('n.employee_id IS NOT NULL');
    if (q.userId) {
      w.push('n.user_id = ?');
      params.push(q.userId);
    }
    if (q.employeeId) {
      w.push('n.employee_id = ?');
      params.push(q.employeeId);
    }
    if (q.readState === 'read') w.push('n.read_at IS NOT NULL');
    if (q.readState === 'unread') w.push('n.read_at IS NULL');
    if (q.severity) {
      w.push('n.severity = ?');
      params.push(q.severity);
    }
    if (q.dateFrom) {
      w.push('n.created_at >= ?');
      params.push(`${q.dateFrom.slice(0, 10)} 00:00:00`);
    }
    if (q.dateTo) {
      w.push('n.created_at <= ?');
      params.push(`${q.dateTo.slice(0, 10)} 23:59:59.999999`);
    }
    if (q.search?.trim()) {
      const s = `%${q.search.trim()}%`;
      w.push('(n.title LIKE ? OR n.body LIKE ? OR CAST(n.params AS CHAR) LIKE ? OR u.full_name LIKE ? OR u.username LIKE ? OR e.name LIKE ? OR e.code LIKE ?)');
      params.push(s, s, s, s, s, s, s);
    }
    return w.join(' AND ');
  }

  private readonly from = `FROM notifications n
      LEFT JOIN users u ON u.id = n.user_id
      LEFT JOIN employees e ON e.id = n.employee_id
      LEFT JOIN users a ON a.id = n.actor_user_id`;

  async list(q: NotificationLogQueryDto) {
    const params: unknown[] = [];
    const where = this.where(q, params);
    const [rows, [{ total }]] = await Promise.all([
      this.dataSource.query(
        `SELECT n.id, n.type, n.severity, n.title, n.body, n.params, n.link, n.entity_type AS entityType, n.entity_id AS entityId,
                n.read_at AS readAt, n.created_at AS createdAt, n.user_id AS userId, n.employee_id AS employeeId,
                u.full_name AS userName, u.username, e.name AS employeeName, e.code AS employeeCode, a.full_name AS actorName
           ${this.from} WHERE ${where}
          ORDER BY n.created_at DESC LIMIT ? OFFSET ?`,
        [...params, q.perPage, q.skip],
      ) as Promise<LogRow[]>,
      this.dataSource.query(`SELECT COUNT(*) AS total ${this.from} WHERE ${where}`, params) as Promise<{ total: string }[]>,
    ]);
    const items = rows.map((r) => ({
      ...r,
      params: typeof r.params === 'string' ? (JSON.parse(r.params) as Record<string, unknown>) : r.params,
      module: TYPE_MODULE.get(r.type) ?? null,
      recipientKind: r.employeeId ? 'employee' : 'user',
      recipientName: r.employeeId ? r.employeeName : r.userName,
    }));
    return paginate(items, Number(total), q.page, q.perPage);
  }

  /** Cards above the table — same filters as the list. */
  async summary(q: NotificationLogQueryDto) {
    const params: unknown[] = [];
    const where = this.where(q, params);
    const [stats] = (await this.dataSource.query(
      `SELECT COUNT(*) AS total,
              SUM(n.read_at IS NULL) AS unread,
              SUM(n.user_id IS NOT NULL) AS toUsers,
              SUM(n.employee_id IS NOT NULL) AS toEmployees,
              COUNT(DISTINCT COALESCE(n.user_id, n.employee_id)) AS recipients
         ${this.from} WHERE ${where}`,
      params,
    )) as Record<string, string | null>[];
    return {
      total: Number(stats?.total ?? 0),
      unread: Number(stats?.unread ?? 0),
      toUsers: Number(stats?.toUsers ?? 0),
      toEmployees: Number(stats?.toEmployees ?? 0),
      recipients: Number(stats?.recipients ?? 0),
    };
  }

  /** Filter pick-lists: modules → events, and users. */
  async options() {
    const users: { id: string; name: string; username: string }[] = await this.dataSource.query(
      'SELECT id, full_name AS name, username FROM users WHERE deleted_at IS NULL ORDER BY full_name',
    );
    return {
      modules: NOTIFICATION_MODULES.map((m) => ({
        module: m.module,
        labelAr: m.labelAr,
        events: NOTIFICATION_CATALOG.filter((d) => TYPE_MODULE.get(d.type) === m.module).map((d) => ({ type: d.type, labelAr: d.labelAr })),
      })),
      users,
    };
  }
}
