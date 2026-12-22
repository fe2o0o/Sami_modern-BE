import { BadRequestException } from '@nestjs/common';
import { EntityManager, In } from 'typeorm';
import { ChartOfAccount } from '../chart-of-account/entities/chart-of-account.entity';
import { AccountType } from '../chart-of-account/enums/account.enum';
import { CostCenter } from './entities/cost-center.entity';
import { JournalSourceType } from '../journal-entry/enums/journal-entry.enum';

/** Account types whose lines carry a cost center (income statement accounts). */
export const COST_CENTER_ACCOUNT_TYPES: ReadonlySet<string> = new Set([
  AccountType.REVENUE,
  AccountType.EXPENSE,
]);

/** The fields of a journal line this module reads / fills. */
export interface CostCenterLine {
  accountId: string;
  costCenterId?: string | null;
  branchId?: string | null;
  employeeId?: string | null;
  productId?: string | null;
}

/** What the engine knows about the entry the lines belong to. */
export interface CostCenterContext {
  /** Journal entry typed by a user — a center only on revenue / expense lines. */
  manual: boolean;
  sourceType?: string | null;
  sourceId?: string | null;
  branchId?: string | null;
  /**
   * false = never refuse a line left without a center, even with «إلزام مركز
   * التكلفة» on (the legacy tagging script only fills what it can).
   */
  enforceRequired?: boolean;
}

const SALES_SOURCES: ReadonlySet<string> = new Set([
  JournalSourceType.SALES_INVOICE,
  JournalSourceType.SALES_DELIVERY,
  JournalSourceType.SALES_RETURN,
]);

type CenterRow = {
  id: string;
  name: string;
  isActive: boolean;
  isHeader: boolean;
};

/** One row from a raw query (column names as written in the SQL). */
async function rawOne<T>(
  manager: EntityManager,
  sql: string,
  params: unknown[],
): Promise<T | undefined> {
  const rows = await manager.query<T[]>(sql, params);
  return rows[0];
}

/**
 * Centers that come from the source document (phase 2), per line index:
 *  - sales invoice / delivery / return → the branch's sales center;
 *  - manufacturing → internal-production or external-manufacturing center
 *    (revenue / expense lines + the lines of the made product, for analysis);
 *  - stock adjustment → the warehouse's center;
 *  - any revenue / expense line carrying an employee → the employee's center,
 *    else the department's.
 */
async function documentCenters(
  lines: CostCenterLine[],
  pnl: (l: CostCenterLine) => boolean,
  manager: EntityManager,
  ctx: CostCenterContext,
): Promise<(string | null)[]> {
  const out: (string | null)[] = lines.map(() => null);
  const type = (ctx.sourceType ?? '') as JournalSourceType | '';

  if (SALES_SOURCES.has(type)) {
    const branchIds = [
      ...new Set(
        lines
          .map((l) => l.branchId ?? ctx.branchId)
          .filter((b): b is string => !!b),
      ),
    ];
    if (branchIds.length) {
      const rows = await manager.query<{ id: string; c: string | null }[]>(
        `SELECT id, sales_cost_center_id AS c FROM branches WHERE id IN (${branchIds.map(() => '?').join(',')})`,
        branchIds,
      );
      const byBranch = new Map(rows.map((r) => [r.id, r.c]));
      lines.forEach((l, i) => {
        const b = l.branchId ?? ctx.branchId;
        if (pnl(l) && b) out[i] = byBranch.get(b) ?? null;
      });
    }
  } else if (type === JournalSourceType.MANUFACTURING && ctx.sourceId) {
    const order = await rawOne<{ f: string | null; p: string | null }>(
      manager,
      'SELECT factory_supplier_id AS f, product_id AS p FROM manufacturing_orders WHERE id = ?',
      [ctx.sourceId],
    );
    if (order) {
      const s = await rawOne<{ i: string | null; e: string | null }>(
        manager,
        'SELECT internal_production_cost_center_id AS i, external_manufacturing_cost_center_id AS e FROM accounting_settings LIMIT 1',
        [],
      );
      const center = (order.f ? s?.e : s?.i) ?? null;
      lines.forEach((l, i) => {
        if (pnl(l) || (order.p && l.productId === order.p)) out[i] = center;
      });
    }
  } else if (type === JournalSourceType.INVENTORY_ADJUSTMENT && ctx.sourceId) {
    const row = await rawOne<{ c: string | null }>(
      manager,
      'SELECT w.cost_center_id AS c FROM inventory_adjustments a JOIN warehouses w ON w.id = a.warehouse_id WHERE a.id = ?',
      [ctx.sourceId],
    );
    if (row?.c)
      lines.forEach((l, i) => {
        if (pnl(l)) out[i] = row.c;
      });
  }

  const employeeIds = [
    ...new Set(
      lines
        .filter((l, i) => !out[i] && pnl(l) && l.employeeId)
        .map((l) => l.employeeId as string),
    ),
  ];
  if (employeeIds.length) {
    const centers = await employeeCostCenters(employeeIds, manager);
    lines.forEach((l, i) => {
      if (!out[i] && pnl(l) && l.employeeId)
        out[i] = centers.get(l.employeeId) ?? null;
    });
  }
  return out;
}

/** Employee → cost center: the employee's own, else the department's. */
export async function employeeCostCenters(
  employeeIds: string[],
  manager: EntityManager,
): Promise<Map<string, string | null>> {
  if (!employeeIds.length) return new Map();
  const rows = await manager.query<{ id: string; c: string | null }[]>(
    `SELECT e.id, COALESCE(e.cost_center_id, d.cost_center_id) AS c
       FROM employees e LEFT JOIN departments d ON d.id = e.department_id
      WHERE e.id IN (${employeeIds.map(() => '?').join(',')})`,
    employeeIds,
  );
  return new Map(rows.map((r) => [r.id, r.c]));
}

/**
 * Give each journal line its cost center and check the chosen ones.
 *
 * Order for a line without an explicit center (first usable wins):
 *   1. the source document's rule (see {@link documentCenters});
 *   2. the account's default center (`chart_of_accounts.default_cost_center_id`).
 * A mapped center that is inactive / a header is skipped, never an error.
 *
 *  - An explicitly chosen center must exist, be active and not a header.
 *  - `manual`: a center may only sit on a revenue / expense line. System
 *    documents may also tag balance-sheet lines (stock made in manufacturing).
 *  - «إلزام مركز التكلفة» (settings): a revenue / expense line left without a
 *    center is refused.
 *
 * Returns new line objects; amounts and accounts are never touched.
 */
export async function applyCostCenters<T extends CostCenterLine>(
  lines: T[],
  manager: EntityManager,
  ctx: CostCenterContext,
): Promise<T[]> {
  if (!lines.length) return lines;
  const accountIds = [...new Set(lines.map((l) => l.accountId))];
  const accounts = await manager.getRepository(ChartOfAccount).find({
    where: { id: In(accountIds) },
    select: {
      id: true,
      accountType: true,
      accountNameAr: true,
      defaultCostCenterId: true,
    },
    withDeleted: true,
  });
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const pnl = (l: CostCenterLine) => {
    const a = byId.get(l.accountId);
    return !!a && COST_CENTER_ACCOUNT_TYPES.has(a.accountType);
  };

  const fromDocument = ctx.manual
    ? lines.map(() => null)
    : await documentCenters(lines, pnl, manager, ctx);

  const centerIds = new Set<string>();
  for (const l of lines) if (l.costCenterId) centerIds.add(l.costCenterId);
  for (const c of fromDocument) if (c) centerIds.add(c);
  for (const a of accounts)
    if (a.defaultCostCenterId) centerIds.add(a.defaultCostCenterId);
  const centers: CenterRow[] = centerIds.size
    ? await manager.getRepository(CostCenter).find({
        where: { id: In([...centerIds]) },
        select: { id: true, name: true, isActive: true, isHeader: true },
      })
    : [];
  const center = new Map(centers.map((c) => [c.id, c]));
  const usable = (id: string | null | undefined): id is string => {
    const c = id ? center.get(id) : undefined;
    return !!c && c.isActive && !c.isHeader;
  };

  const result = lines.map((line, index) => {
    const account = byId.get(line.accountId);
    const onIncomeStatement = pnl(line);
    if (line.costCenterId) {
      const c = center.get(line.costCenterId);
      const label = `السطر ${index + 1}`;
      if (!c)
        throw new BadRequestException(
          `${label}: مركز التكلفة المختار غير موجود`,
        );
      if (c.isHeader)
        throw new BadRequestException(
          `${label}: «${c.name}» مركز رئيسي للتجميع فقط — اختر مركزاً فرعياً`,
        );
      if (!c.isActive)
        throw new BadRequestException(
          `${label}: مركز التكلفة «${c.name}» غير نشط`,
        );
      if (ctx.manual && !onIncomeStatement) {
        throw new BadRequestException(
          `${label}: مركز التكلفة يُحدَّد على حسابات الإيرادات والمصروفات فقط («${account?.accountNameAr ?? ''}» ليس منها)`,
        );
      }
      return line;
    }
    const doc = fromDocument[index];
    if (usable(doc)) return { ...line, costCenterId: doc };
    if (onIncomeStatement && usable(account?.defaultCostCenterId)) {
      return { ...line, costCenterId: account.defaultCostCenterId };
    }
    return line;
  });

  const missing = result.findIndex((l) => pnl(l) && !l.costCenterId);
  if (missing >= 0 && ctx.enforceRequired !== false) {
    const s = await rawOne<{ r: number | string }>(
      manager,
      'SELECT require_cost_center AS r FROM accounting_settings LIMIT 1',
      [],
    );
    if (Number(s?.r) === 1) {
      const name = byId.get(result[missing].accountId)?.accountNameAr ?? '';
      throw new BadRequestException(
        `السطر ${missing + 1}: الحساب «${name}» يحتاج مركز تكلفة (إلزام مركز التكلفة مفعّل في الإعدادات) — اختر مركزاً أو اربط المستند بمركز من «مراكز التكلفة ← الربط»`,
      );
    }
  }
  return result;
}
