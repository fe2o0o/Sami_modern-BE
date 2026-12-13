import { BadRequestException } from '@nestjs/common';
import { In, Repository } from 'typeorm';
import { ChartOfAccount } from '../chart-of-account/entities/chart-of-account.entity';
import {
  SETTING_ACCOUNT_RULE_BY_KEY,
  SettingAccountRule,
} from './accounting-setting.rules';

/** Does an account fit a rule? Active, posting, of the rule's type and (when listed) sub-type. */
export function accountFitsRule(
  a: ChartOfAccount,
  rule: SettingAccountRule,
): boolean {
  return (
    a.isActive &&
    a.allowPosting &&
    !a.isHeader &&
    a.accountType === rule.accountType &&
    (!rule.subTypes.length ||
      (!!a.accountSubType && rule.subTypes.includes(a.accountSubType)))
  );
}

/**
 * Throw a labelled 400 for the first account that doesn't fit its rule. `label`
 * overrides the rule's own (e.g. «حساب المخزون» on a product category).
 */
export async function assertAccountsFitRules(
  repo: Repository<ChartOfAccount>,
  entries: { rule: SettingAccountRule; id: string; label?: string }[],
): Promise<void> {
  if (!entries.length) return;
  const accounts = await repo.find({
    where: { id: In([...new Set(entries.map((e) => e.id))]) },
  });
  const byId = new Map(
    accounts.map((a): [string, ChartOfAccount] => [a.id, a]),
  );
  for (const { rule, id, label = rule.label } of entries) {
    const account = byId.get(id);
    if (!account)
      throw new BadRequestException(`${label}: الحساب المحدد غير موجود`);
    if (!account.isActive)
      throw new BadRequestException(`${label}: الحساب غير نشط`);
    if (account.isHeader || !account.allowPosting) {
      throw new BadRequestException(
        `${label}: يجب اختيار حساب فرعي قابل للترحيل (وليس حساباً رئيسياً)`,
      );
    }
    if (account.accountType !== rule.accountType) {
      throw new BadRequestException(
        `${label}: نوع الحساب غير مناسب لهذا الإعداد`,
      );
    }
    if (
      rule.subTypes.length &&
      (!account.accountSubType ||
        !rule.subTypes.includes(account.accountSubType))
    ) {
      throw new BadRequestException(
        `${label}: تصنيف الحساب غير مناسب لهذا الإعداد`,
      );
    }
  }
}

/**
 * Account overrides on product categories and products follow the matching
 * accounting-settings defaults (inventory / COGS / sales revenue).
 */
export const PRODUCT_ACCOUNT_FIELDS = [
  {
    key: 'inventoryAccountId',
    rule: SETTING_ACCOUNT_RULE_BY_KEY.get('finishedGoodsInventoryAccountId')!,
    label: 'حساب المخزون',
  },
  {
    key: 'cogsAccountId',
    rule: SETTING_ACCOUNT_RULE_BY_KEY.get('costOfGoodsSoldAccountId')!,
    label: 'حساب تكلفة البضاعة',
  },
  {
    key: 'salesAccountId',
    rule: SETTING_ACCOUNT_RULE_BY_KEY.get('salesRevenueAccountId')!,
    label: 'حساب الإيراد',
  },
] as const;

type ProductAccountKey = (typeof PRODUCT_ACCOUNT_FIELDS)[number]['key'];

/**
 * Check the product-account overrides a create/update sets. Only values that
 * CHANGE are checked, so a record saved before this rule can still be edited
 * (its old account is kept as is until someone picks a new one).
 */
export function assertProductAccounts(
  repo: Repository<ChartOfAccount>,
  dto: Partial<Record<ProductAccountKey, string | null>>,
  current?: Partial<Record<ProductAccountKey, string | null>>,
): Promise<void> {
  return assertAccountsFitRules(
    repo,
    PRODUCT_ACCOUNT_FIELDS.filter(
      ({ key }) => !!dto[key] && dto[key] !== current?.[key],
    ).map(({ key, rule, label }) => ({
      rule,
      label,
      id: dto[key]!,
    })),
  );
}
