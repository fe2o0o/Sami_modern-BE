import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import {
  ALL_BRANCHES_PERMISSION,
  SUPER_ADMIN_ROLE_CODE,
} from '../permissions/permissions.service';
import { PERMISSION_ACTION_LABELS, PERMISSION_CATALOG, PermissionAction } from '../permissions/permission.catalog';
import { NotificationRule } from './entities/notification-rule.entity';
import { NOTIFICATION_CATALOG, NOTIFICATION_GROUPS, NOTIFICATION_MODULES, NotificationEventDef, notificationEventDef } from './notification.catalog';
import { UpdateNotificationRuleDto } from './dto/notification-rule.dto';

/** The rule in force for an event: the admin's row, or the catalog defaults. */
export interface EffectiveRule {
  enabled: boolean;
  notifyPermissionHolders: boolean;
  notifyEmployee: boolean;
  branchScoped: boolean;
  roleIds: string[];
  userIds: string[];
  /** true when the admin changed it (a row exists). */
  customized: boolean;
  updatedAt: Date | null;
}

/** Rules change rarely and are read on every event → a short in-process cache. */
const CACHE_MS = 30_000;

/** Labels of permission keys, e.g. `leaves.approve` → «إجازات الموظفين» + «اعتماد». */
const PERMISSION_LABELS = new Map<string, { moduleLabelAr: string; actionLabelAr: string }>(
  PERMISSION_CATALOG.flatMap((g) =>
    g.modules.flatMap((m) =>
      m.actions.map((a) => [`${m.module}.${a}`, { moduleLabelAr: m.labelAr, actionLabelAr: PERMISSION_ACTION_LABELS[a as PermissionAction] }] as const),
    ),
  ),
);

/**
 * «إعدادات الإشعارات»: per-event admin rules (on/off, who receives it) and the
 * recipient resolution used by NotificationService.emit.
 */
@Injectable()
export class NotificationRuleService {
  private cache: { at: number; rows: Map<string, NotificationRule>; roleIdByCode: Map<string, string> } | null = null;

  constructor(
    @InjectRepository(NotificationRule)
    private readonly repo: Repository<NotificationRule>,
    private readonly dataSource: DataSource,
  ) {}

  private async rows(): Promise<Map<string, NotificationRule>> {
    return (await this.load()).rows;
  }

  private async load() {
    if (this.cache && Date.now() - this.cache.at < CACHE_MS) return this.cache;
    const [rules, roles] = await Promise.all([
      this.repo.find(),
      this.dataSource.query('SELECT id, code FROM roles WHERE deleted_at IS NULL') as Promise<{ id: string; code: string }[]>,
    ]);
    this.cache = {
      at: Date.now(),
      rows: new Map(rules.map((r) => [r.type, r])),
      roleIdByCode: new Map(roles.map((r) => [r.code, r.id])),
    };
    return this.cache;
  }

  /** The catalog's default roles (by code) → role ids, e.g. the admin role. */
  private defaultRoleIds(def: NotificationEventDef | undefined): string[] {
    const map = this.cache?.roleIdByCode;
    return (def?.defaults.roleCodes ?? []).map((c) => map?.get(c)).filter((id): id is string => !!id);
  }

  private toEffective(def: NotificationEventDef | undefined, row: NotificationRule | undefined): EffectiveRule {
    const d = def?.defaults ?? { enabled: true, notifyPermissionHolders: true, notifyEmployee: false, branchScoped: true };
    if (!row) {
      return {
        enabled: d.enabled,
        notifyPermissionHolders: d.notifyPermissionHolders,
        notifyEmployee: d.notifyEmployee,
        branchScoped: d.branchScoped,
        roleIds: this.defaultRoleIds(def),
        userIds: [],
        customized: false,
        updatedAt: null,
      };
    }
    return {
      enabled: !!row.enabled,
      notifyPermissionHolders: !!row.notifyPermissionHolders,
      notifyEmployee: !!row.notifyEmployee,
      branchScoped: !!row.branchScoped,
      roleIds: row.roleIds ?? [],
      userIds: row.userIds ?? [],
      customized: true,
      updatedAt: row.updatedAt,
    };
  }

  async effective(type: string): Promise<EffectiveRule> {
    return this.toEffective(notificationEventDef(type), (await this.rows()).get(type));
  }

  /**
   * Active ERP users who receive the staff copy of an event: permission holders
   * (when on) ∪ users of the extra roles ∪ the extra users — and, when the rule is
   * branch-scoped, only those who see one of `branchIds` (super-admin /
   * `all_branches.view` / assigned). Empty branchIds = not branch-bound.
   */
  async staffRecipients(type: string, rule: EffectiveRule, branchIds: (string | null | undefined)[] | null): Promise<string[]> {
    const rows = await this.candidates(type, rule, rule.branchScoped ? branchIds : null);
    return rows.map((r) => r.id);
  }

  private async candidates(type: string, rule: EffectiveRule, branchIds: (string | null | undefined)[] | null) {
    const def = notificationEventDef(type);
    const perms = rule.notifyPermissionHolders ? def?.permissions ?? [] : [];
    const roleIds = rule.roleIds.filter(Boolean);
    const userIds = rule.userIds.filter(Boolean);
    const branches = [...new Set((branchIds ?? []).filter((b): b is string => !!b))];

    const who: string[] = [];
    const params: unknown[] = [];
    if (perms.length) {
      who.push('(r.code = ? OR EXISTS (SELECT 1 FROM role_permissions rp WHERE rp.role_id = u.role_id AND rp.permission_key IN (?)))');
      params.push(SUPER_ADMIN_ROLE_CODE, perms);
    }
    if (roleIds.length) {
      who.push('u.role_id IN (?)');
      params.push(roleIds);
    }
    if (userIds.length) {
      who.push('u.id IN (?)');
      params.push(userIds);
    }
    if (!who.length) return [];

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
          AND (${who.join(' OR ')})
          ${branchSql}`,
      params,
    );
    return rows;
  }

  /** For each user: sees every branch (super-admin / all_branches.view), else their branches. */
  async branchAccess(userIds: string[]): Promise<Map<string, { all: boolean; branches: string[] }>> {
    const out = new Map<string, { all: boolean; branches: string[] }>();
    if (!userIds.length) return out;
    const rows: { id: string; all: number | string }[] = await this.dataSource.query(
      `SELECT u.id,
              (r.code = ? OR EXISTS (SELECT 1 FROM role_permissions rp WHERE rp.role_id = u.role_id AND rp.permission_key = ?)) AS \`all\`
         FROM users u INNER JOIN roles r ON r.id = u.role_id WHERE u.id IN (?)`,
      [SUPER_ADMIN_ROLE_CODE, ALL_BRANCHES_PERMISSION, userIds],
    );
    const ub: { userId: string; branchId: string }[] = await this.dataSource.query(
      'SELECT user_id AS userId, branch_id AS branchId FROM user_branches WHERE user_id IN (?)',
      [userIds],
    );
    for (const r of rows) out.set(r.id, { all: Number(r.all) === 1, branches: [] });
    for (const b of ub) out.get(b.userId)?.branches.push(b.branchId);
    return out;
  }

  // ── admin API ────────────────────────────────────────

  /** Every configurable event (grouped) with the rule in force + pick-lists. */
  async list() {
    const rows = await this.rows();
    const [roles, users] = await Promise.all([
      this.dataSource.query(
        'SELECT id, name, name_en AS nameEn, code FROM roles WHERE deleted_at IS NULL AND is_active = 1 ORDER BY name',
      ) as Promise<{ id: string; name: string; nameEn: string | null; code: string }[]>,
      this.dataSource.query(
        `SELECT u.id, u.full_name AS name, u.username, r.name AS roleName
           FROM users u INNER JOIN roles r ON r.id = u.role_id
          WHERE u.deleted_at IS NULL AND u.is_active = 1
          ORDER BY u.full_name`,
      ) as Promise<{ id: string; name: string; username: string; roleName: string }[]>,
    ]);
    return {
      modules: NOTIFICATION_MODULES.map((m) => ({
        module: m.module,
        labelAr: m.labelAr,
        icon: m.icon,
        groups: NOTIFICATION_GROUPS.filter((g) => g.module === m.module).map((g) => ({
          group: g.group,
          labelAr: g.labelAr,
          events: NOTIFICATION_CATALOG.filter((d) => d.group === g.group).map((d) => this.describe(d, rows.get(d.type))),
        })),
      })),
      roles,
      users,
    };
  }

  private describe(def: NotificationEventDef, row: NotificationRule | undefined) {
    return {
      type: def.type,
      labelAr: def.labelAr,
      descriptionAr: def.descriptionAr,
      permissions: def.permissions.map((key) => ({ key, ...(PERMISSION_LABELS.get(key) ?? { moduleLabelAr: key, actionLabelAr: '' }) })),
      employeeAudience: def.employeeAudience,
      staffAudience: def.staffAudience,
      defaults: def.defaults,
      rule: this.toEffective(def, row),
    };
  }

  private def(type: string): NotificationEventDef {
    const def = notificationEventDef(type);
    if (!def) throw new NotFoundException('نوع الإشعار غير معروف');
    return def;
  }

  async update(type: string, dto: UpdateNotificationRuleDto, actorId: string | undefined) {
    const def = this.def(type);
    const roleIds = [...new Set(dto.roleIds ?? [])];
    const userIds = [...new Set(dto.userIds ?? [])];
    if (roleIds.length) {
      const [{ n }] = await this.dataSource.query('SELECT COUNT(*) n FROM roles WHERE deleted_at IS NULL AND id IN (?)', [roleIds]);
      if (Number(n) !== roleIds.length) throw new BadRequestException('أحد الأدوار المختارة غير موجود');
    }
    if (userIds.length) {
      const [{ n }] = await this.dataSource.query('SELECT COUNT(*) n FROM users WHERE deleted_at IS NULL AND id IN (?)', [userIds]);
      if (Number(n) !== userIds.length) throw new BadRequestException('أحد المستخدمين المختارين غير موجود');
    }
    await this.repo.save(
      this.repo.create({
        type: def.type,
        enabled: dto.enabled,
        notifyPermissionHolders: def.staffAudience && dto.notifyPermissionHolders,
        notifyEmployee: def.employeeAudience && dto.notifyEmployee,
        branchScoped: dto.branchScoped,
        roleIds: def.staffAudience ? roleIds : [],
        userIds: def.staffAudience ? userIds : [],
        updatedBy: actorId ?? null,
      }),
    );
    this.cache = null;
    return this.describe(def, (await this.rows()).get(def.type));
  }

  /** Back to the catalog defaults (drops the admin's row). */
  async reset(type: string) {
    const def = this.def(type);
    await this.repo.delete({ type: def.type });
    this.cache = null;
    return this.describe(def, undefined);
  }

  /**
   * Who would receive the staff copy (ignoring branches) and why — plus each
   * user's branch reach, so the admin sees the effect of «حسب الفرع».
   */
  async recipients(type: string) {
    const def = this.def(type);
    const rule = await this.effective(def.type);
    const ids = def.staffAudience ? (await this.candidates(def.type, rule, null)).map((r) => r.id) : [];
    if (!ids.length) return { enabled: rule.enabled, notifyEmployee: rule.notifyEmployee, users: [] };
    const users: { id: string; name: string; username: string; roleId: string; roleName: string; roleCode: string }[] = await this.dataSource.query(
      `SELECT u.id, u.full_name AS name, u.username, u.role_id AS roleId, r.name AS roleName, r.code AS roleCode
         FROM users u INNER JOIN roles r ON r.id = u.role_id WHERE u.id IN (?) ORDER BY u.full_name`,
      [ids],
    );
    const allBranchRoles = new Set(
      ((await this.dataSource.query('SELECT role_id AS roleId FROM role_permissions WHERE permission_key = ?', [ALL_BRANCHES_PERMISSION])) as { roleId: string }[]).map((x) => x.roleId),
    );
    const holderRoles = new Set(
      def.permissions.length
        ? ((await this.dataSource.query('SELECT DISTINCT role_id AS roleId FROM role_permissions WHERE permission_key IN (?)', [def.permissions])) as { roleId: string }[]).map((x) => x.roleId)
        : [],
    );
    const branchRows: { userId: string; name: string }[] = await this.dataSource.query(
      'SELECT ub.user_id AS userId, b.name FROM user_branches ub INNER JOIN branches b ON b.id = ub.branch_id WHERE ub.user_id IN (?) ORDER BY b.name',
      [ids],
    );
    const branches = new Map<string, string[]>();
    for (const b of branchRows) branches.set(b.userId, [...(branches.get(b.userId) ?? []), b.name]);
    return {
      enabled: rule.enabled,
      notifyEmployee: rule.notifyEmployee,
      users: users.map((u) => {
        const admin = u.roleCode === SUPER_ADMIN_ROLE_CODE;
        const via: string[] = [];
        if (rule.notifyPermissionHolders && (admin || holderRoles.has(u.roleId))) via.push('permission');
        if (rule.roleIds.includes(u.roleId)) via.push('role');
        if (rule.userIds.includes(u.id)) via.push('user');
        return {
          id: u.id,
          name: u.name,
          username: u.username,
          roleName: u.roleName,
          via,
          allBranches: admin || allBranchRoles.has(u.roleId),
          branches: branches.get(u.id) ?? [],
        };
      }),
    };
  }
}
