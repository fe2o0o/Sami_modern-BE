import { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { AccountingSettingService } from '../src/modules/accounting-setting/accounting-setting.service';
import { ProductCategoryService } from '../src/modules/product-category/product-category.service';
import { ProductService } from '../src/modules/product/product.service';
import { LookupsService } from '../src/modules/lookups/lookups.service';
import { ChartOfAccount } from '../src/modules/chart-of-account/entities/chart-of-account.entity';
import {
  AccountNature,
  AccountSubType,
  AccountType,
} from '../src/modules/chart-of-account/enums/account.enum';

/**
 * WRITES to the database in .env (run on a dev copy only):
 *   ACCOUNT_RULES_DB_TEST=1 npx jest --config ./test/jest-e2e.json account-rules
 * H2: account overrides must fit their purpose —
 *  - «حساب رسوم التصنيع» only takes a manufacturing-expense account, never the
 *    salaries / commissions account; a value saved before the rule stays listed
 *    and doesn't block saving the page;
 *  - category / product inventory · COGS · revenue accounts follow the settings rules;
 *    an unchanged older value doesn't block editing.
 * Leaves nothing behind: the temp account is deleted, the settings and the
 * category restored / removed.
 */
const enabled = process.env.ACCOUNT_RULES_DB_TEST === '1';

(enabled ? describe : describe.skip)(
  'account rules ↔ database (writes)',
  () => {
    let app: INestApplicationContext;
    let ds: DataSource;

    beforeAll(async () => {
      app = await NestFactory.createApplicationContext(AppModule, {
        logger: false,
      });
      ds = app.get(DataSource);
    }, 120000);

    afterAll(async () => {
      await app?.close();
    });

    const leaf = async (
      type: string,
      subType: string | null,
    ): Promise<string> => {
      const [r]: { id: string }[] = await ds.query(
        `SELECT id FROM chart_of_accounts WHERE account_type = ? AND ${subType ? 'account_sub_type = ?' : '1=1'}
          AND allow_posting = 1 AND is_header = 0 AND is_active = 1 AND deleted_at IS NULL ORDER BY account_code LIMIT 1`,
        subType ? [type, subType] : [type],
      );
      expect(r).toBeDefined();
      return r.id;
    };

    it('manufacturing fee account: manufacturing expense only, never salaries/commissions', async () => {
      const settings = app.get(AccountingSettingService);
      const before = await settings.get();
      const operating = await leaf('expense', 'operating_expense');
      const repo = ds.getRepository(ChartOfAccount);
      const temp = await repo.save(
        repo.create({
          accountCode: `E2E-MFG-${Date.now()}`.slice(0, 50),
          accountNameAr: 'e2e مصروف صناعي',
          accountType: AccountType.EXPENSE,
          accountNature: AccountNature.DEBIT,
          accountSubType: AccountSubType.MANUFACTURING_EXPENSE,
          isHeader: false,
          allowPosting: true,
          isActive: true,
        }),
      );
      try {
        await expect(
          settings.update({ manufacturingFeeAccountId: operating }),
        ).rejects.toThrow(/حساب رسوم التصنيع.*تصنيف الحساب غير مناسب/);
        // A manufacturing-expense account that is ALSO the salaries account → refused.
        await expect(
          settings.update({
            manufacturingFeeAccountId: temp.id,
            salariesExpenseAccountId: temp.id,
          }),
        ).rejects.toThrow(/مستقلاً عن حساب الرواتب/);
        await settings.update({ manufacturingFeeAccountId: temp.id });
        expect((await settings.get()).manufacturingFeeAccountId).toBe(temp.id);
        expect(
          (await settings.accountOptions()).manufacturingFeeAccountId.some(
            (o) => o.id === operating,
          ),
        ).toBe(false);

        // An older value outside the rule: listed, and saving the page unchanged still works.
        await ds.query(
          'UPDATE accounting_settings SET manufacturing_fee_account_id = ? WHERE id = ?',
          [operating, before.id],
        );
        expect(
          (await settings.accountOptions()).manufacturingFeeAccountId.some(
            (o) => o.id === operating,
          ),
        ).toBe(true);
        await settings.update({ manufacturingFeeAccountId: operating });
      } finally {
        await ds.query(
          'UPDATE accounting_settings SET manufacturing_fee_account_id = ?, salaries_expense_account_id = ? WHERE id = ?',
          [
            before.manufacturingFeeAccountId,
            before.salariesExpenseAccountId,
            before.id,
          ],
        );
        await repo.delete(temp.id);
      }
    }, 60000);

    it('category / product accounts follow the inventory · COGS · revenue rules', async () => {
      const categories = app.get(ProductCategoryService);
      const inventory = await leaf('asset', 'inventory_finished_goods').catch(
        () => leaf('asset', 'inventory_raw_material'),
      );
      const cogs = await leaf('expense', 'cogs');
      const revenue = await leaf('revenue', 'sales_revenue');
      const operating = await leaf('expense', 'operating_expense');

      const options = await app.get(LookupsService).productAccountOptions();
      expect(options.inventoryAccountId.some((o) => o.id === inventory)).toBe(
        true,
      );
      expect(options.cogsAccountId.some((o) => o.id === cogs)).toBe(true);
      expect(options.cogsAccountId.some((o) => o.id === operating)).toBe(false);
      expect(options.salesAccountId.some((o) => o.id === revenue)).toBe(true);

      const base = { name: `e2e تصنيف حسابات ${Date.now()}`, isActive: true };
      await expect(
        categories.create({ ...base, cogsAccountId: revenue }),
      ).rejects.toThrow(/حساب تكلفة البضاعة/);
      await expect(
        categories.create({ ...base, inventoryAccountId: operating }),
      ).rejects.toThrow(/حساب المخزون/);
      await expect(
        categories.create({ ...base, salesAccountId: cogs }),
      ).rejects.toThrow(/حساب الإيراد/);

      const cat = await categories.create({
        ...base,
        inventoryAccountId: inventory,
        cogsAccountId: cogs,
        salesAccountId: revenue,
      });
      try {
        await expect(
          categories.update(cat.id, { cogsAccountId: operating }),
        ).rejects.toThrow(/حساب تكلفة البضاعة/);
        // An older, now-invalid value sent back unchanged doesn't block an edit.
        await ds.query(
          'UPDATE product_categories SET cogs_account_id = ? WHERE id = ?',
          [operating, cat.id],
        );
        const edited = await categories.update(cat.id, {
          name: `${base.name} ✓`,
          cogsAccountId: operating,
        });
        expect(edited.name).toContain('✓');
      } finally {
        await categories.remove(cat.id);
      }

      const [product]: { id: string }[] = await ds.query(
        "SELECT id FROM products WHERE name_en = 'E2E test product 1' AND deleted_at IS NULL LIMIT 1",
      );
      if (product) {
        await expect(
          app
            .get(ProductService)
            .update(product.id, { salesAccountId: operating }),
        ).rejects.toThrow(/حساب الإيراد/);
      }
    }, 60000);
  },
);
