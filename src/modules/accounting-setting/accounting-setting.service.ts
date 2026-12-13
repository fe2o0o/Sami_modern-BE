import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AccountingSetting } from './entities/accounting-setting.entity';
import { UpdateAccountingSettingDto } from './dto/update-accounting-setting.dto';
import {
  SETTING_ACCOUNT_RULES,
  SETTING_ACCOUNT_RULE_BY_KEY,
} from './accounting-setting.rules';
import { ChartOfAccount } from '../chart-of-account/entities/chart-of-account.entity';
import { accountFitsRule, assertAccountsFitRules } from './account-rule.check';

/** Valid account options for one setting field (labelled `code - nameAr`). */
export interface AccountOption {
  id: string;
  name: string;
}

@Injectable()
export class AccountingSettingService {
  constructor(
    @InjectRepository(AccountingSetting)
    private readonly settingRepository: Repository<AccountingSetting>,
    @InjectRepository(ChartOfAccount)
    private readonly accountRepository: Repository<ChartOfAccount>,
  ) {}

  /** Return the one settings record, creating an empty one on first access. */
  async get(): Promise<AccountingSetting> {
    const existing = await this.settingRepository.findOne({
      where: {},
      order: { createdAt: 'ASC' },
    });
    if (existing) {
      return existing;
    }
    return this.settingRepository.save(this.settingRepository.create({}));
  }

  /** Update the settings record after validating every selected account. */
  async update(dto: UpdateAccountingSettingDto): Promise<AccountingSetting> {
    const setting = await this.get();
    await this.validateAccounts(dto, setting);
    const next = { ...setting, ...dto };
    const touched = (['manufacturingFeeAccountId', 'salariesExpenseAccountId', 'commissionExpenseAccountId'] as const).some(
      (k) => dto[k] !== undefined && dto[k] !== setting[k],
    );
    // The internal manufacturing fee is CREDITED when goods are produced; on the
    // salaries or commissions account it would silently net those expenses down.
    if (
      touched &&
      next.manufacturingFeeAccountId &&
      (next.manufacturingFeeAccountId === next.salariesExpenseAccountId ||
        next.manufacturingFeeAccountId === next.commissionExpenseAccountId)
    ) {
      throw new BadRequestException('حساب رسوم التصنيع يجب أن يكون حساباً مستقلاً عن حساب الرواتب وحساب العمولات');
    }
    if (dto.employeeAdvancesAccountId && dto.employeeAdvancesAccountId === dto.employeeCustodyAccountId) {
      throw new BadRequestException('حساب سلف الموظفين وحساب عُهد الموظفين يجب أن يكونا حسابين مختلفين');
    }
    Object.assign(setting, dto);
    const saved = await this.settingRepository.save(setting);
    // employee accounts always ask for the employee on manual journal lines
    const flag = [saved.employeeAdvancesAccountId, saved.employeeCustodyAccountId, saved.salariesPayableAccountId, saved.manufacturingWagesPayableAccountId].filter((v): v is string => !!v);
    if (flag.length) await this.settingRepository.manager.update(ChartOfAccount, flag, { requiresEmployee: true });
    return saved;
  }

  /**
   * Valid account options per setting field, so each dropdown only ever shows
   * accounts appropriate for that setting. Only active, posting, non-header
   * accounts matching the field's type + subtypes are returned.
   */
  async accountOptions(): Promise<Record<string, AccountOption[]>> {
    const accounts = await this.accountRepository.find({
      where: { isActive: true, allowPosting: true, isHeader: false },
      order: { accountCode: 'ASC' },
    });

    const setting = (await this.get()) as unknown as Record<string, string | null>;
    const label = (a: ChartOfAccount): AccountOption => ({ id: a.id, name: `${a.accountCode} - ${a.accountNameAr}` });
    const result: Record<string, AccountOption[]> = {};
    for (const rule of SETTING_ACCOUNT_RULES) {
      const fit = accounts.filter((a) => accountFitsRule(a, rule));
      // A value saved before a rule was tightened stays listed, so the dropdown
      // doesn't show it blank (it can be kept, but not newly chosen).
      const saved = setting[rule.key];
      const legacy = saved && !fit.some((a) => a.id === saved) ? accounts.find((a) => a.id === saved) : undefined;
      result[rule.key] = (legacy ? [legacy, ...fit] : fit).map(label);
    }
    return result;
  }

  // =========================================================
  // VALIDATION
  // =========================================================
  /**
   * Every account the update CHANGES must fit its field's rule. Unchanged values
   * are left alone, so a setting saved before a rule was tightened doesn't block
   * saving the rest of the page.
   */
  private async validateAccounts(dto: UpdateAccountingSettingDto, current: AccountingSetting): Promise<void> {
    const changed = Object.entries(dto).filter(
      ([key, value]) =>
        SETTING_ACCOUNT_RULE_BY_KEY.has(key) && !!value && value !== (current as unknown as Record<string, unknown>)[key],
    ) as [string, string][];
    await assertAccountsFitRules(
      this.accountRepository,
      changed.map(([key, id]) => ({ rule: SETTING_ACCOUNT_RULE_BY_KEY.get(key)!, id })),
    );
  }
}
