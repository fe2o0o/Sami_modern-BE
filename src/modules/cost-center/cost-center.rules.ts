import { BadRequestException } from '@nestjs/common';
import { EntityManager, In } from 'typeorm';
import { ChartOfAccount } from '../chart-of-account/entities/chart-of-account.entity';
import { AccountType } from '../chart-of-account/enums/account.enum';
import { CostCenter } from './entities/cost-center.entity';

/** Account types whose lines carry a cost center (income statement accounts). */
export const COST_CENTER_ACCOUNT_TYPES: ReadonlySet<string> = new Set([
  AccountType.REVENUE,
  AccountType.EXPENSE,
]);

/** The fields of a journal line this module reads / fills. */
export interface CostCenterLine {
  accountId: string;
  costCenterId?: string | null;
}

/**
 * Give each journal line its cost center and check the chosen ones.
 *
 *  - An explicitly chosen center must exist, be active and not a header.
 *  - A revenue / expense line without one gets its account's default center
 *    (`chart_of_accounts.default_cost_center_id`) when that center is usable.
 *  - `manual` (journal entries typed by a user): a center may only sit on a
 *    revenue / expense line. System documents may also tag balance-sheet lines
 *    (e.g. stock loaded in manufacturing) for analysis.
 *
 * Returns new line objects; amounts and accounts are never touched.
 */
export async function applyCostCenters<T extends CostCenterLine>(
  lines: T[],
  manager: EntityManager,
  opts: { manual: boolean },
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

  const centerIds = new Set<string>();
  for (const l of lines) if (l.costCenterId) centerIds.add(l.costCenterId);
  for (const a of accounts)
    if (a.defaultCostCenterId) centerIds.add(a.defaultCostCenterId);
  const centers = centerIds.size
    ? await manager.getRepository(CostCenter).find({
        where: { id: In([...centerIds]) },
        select: { id: true, name: true, isActive: true, isHeader: true },
      })
    : [];
  const center = new Map(centers.map((c) => [c.id, c]));
  const usable = (id: string | null | undefined) => {
    const c = id ? center.get(id) : undefined;
    return !!c && c.isActive && !c.isHeader;
  };

  return lines.map((line, index) => {
    const account = byId.get(line.accountId);
    const onIncomeStatement =
      !!account && COST_CENTER_ACCOUNT_TYPES.has(account.accountType);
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
      if (opts.manual && !onIncomeStatement) {
        throw new BadRequestException(
          `${label}: مركز التكلفة يُحدَّد على حسابات الإيرادات والمصروفات فقط («${account?.accountNameAr ?? ''}» ليس منها)`,
        );
      }
      return line;
    }
    if (onIncomeStatement && usable(account?.defaultCostCenterId)) {
      return { ...line, costCenterId: account.defaultCostCenterId };
    }
    return line;
  });
}
