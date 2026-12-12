import { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { PurchaseInvoiceService } from '../src/modules/purchase-invoice/purchase-invoice.service';
import { PurchaseInvoicePostingService } from '../src/modules/purchase-invoice/purchase-invoice-posting.service';
import { PurchaseReturnService } from '../src/modules/purchase-return/purchase-return.service';
import { PurchaseReturnPostingService } from '../src/modules/purchase-return/purchase-return-posting.service';
import { Treasury } from '../src/modules/treasury/entities/treasury.entity';
import { Branch } from '../src/modules/branch/entities/branch.entity';
import { businessToday } from '../src/common/utils/business-date.util';

/**
 * WRITES to the database in .env (run on a dev copy only):
 *   PURCHASE_CASH_DB_TEST=1 npm run test:e2e -- purchase-cash-treasury
 * C4: several treasuries share one GL cash account.
 *  - a cash purchase naming only the GL account lands in ITS branch's treasury;
 *  - one naming a treasury lands there; its return and the reversals follow it;
 *  - two treasuries of the branch on that account → posting refused («اختر الخزنة»);
 *  - a reversal goes back to the cashbook the original used, even when ambiguous now.
 * Every document is reversed; the extra branch / treasuries are left inactive.
 */
const enabled = process.env.PURCHASE_CASH_DB_TEST === '1';
const near = (a: number, b: number) => expect(Math.abs(a - b)).toBeLessThan(0.01);

(enabled ? describe : describe.skip)('cash purchase ↔ treasury (writes)', () => {
  let app: INestApplicationContext;
  let ds: DataSource;
  const extraTreasuries: string[] = [];
  let extraBranch: string | null = null;

  beforeAll(async () => {
    app = await NestFactory.createApplicationContext(AppModule, { logger: false });
    ds = app.get(DataSource);
  }, 120000);

  afterAll(async () => {
    if (ds) {
      for (const id of extraTreasuries) await ds.getRepository(Treasury).update(id, { isActive: false });
      if (extraBranch) await ds.getRepository(Branch).update(extraBranch, { isActive: false });
    }
    await app?.close();
  });

  const moved = async (sourceId: string) => {
    const rows: { treasury_id: string; d: string; c: string }[] = await ds.query(
      'SELECT treasury_id, SUM(debit) d, SUM(credit) c FROM treasury_transactions WHERE source_id = ? AND deleted_at IS NULL GROUP BY treasury_id',
      [sourceId],
    );
    return new Map(rows.map((r) => [r.treasury_id, { in: Number(r.d), out: Number(r.c) }]));
  };

  it('pays from the right treasury and every reversal follows it', async () => {
    const today = businessToday();
    const [row]: { branch_id: string; warehouse_id: string; product_id: string }[] = await ds.query(
      `SELECT w.branch_id, w.id warehouse_id, p.id product_id FROM warehouses w
         JOIN products p ON p.track_inventory = 1 AND p.product_type <> 'service' AND p.deleted_at IS NULL
        WHERE w.is_active = 1 AND w.deleted_at IS NULL AND w.branch_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM stock_audit_sheets s WHERE s.warehouse_id = w.id AND s.status IN ('pending','counting','submitted') AND s.freeze_stock = 1 AND s.deleted_at IS NULL)
        LIMIT 1`,
    );
    const [ta]: { id: string; account_id: string }[] = await ds.query(
      'SELECT id, account_id FROM treasuries WHERE branch_id = ? AND is_active = 1 AND deleted_at IS NULL ORDER BY code LIMIT 1',
      [row.branch_id],
    );
    const [period]: { id: string; fiscal_year_id: string }[] = await ds.query(
      'SELECT id, fiscal_year_id FROM accounting_periods WHERE start_date <= ? AND end_date >= ? AND is_closed = 0 LIMIT 1',
      [today, today],
    );
    const [supplier]: { id: string }[] = await ds.query('SELECT id FROM suppliers WHERE deleted_at IS NULL LIMIT 1');
    const [admin]: { id: string }[] = await ds.query("SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE r.code = 'ADMIN' AND u.deleted_at IS NULL LIMIT 1");
    expect(row && ta && period && supplier && admin).toBeTruthy();
    // Only this test's treasuries may share the account in the branch.
    const [{ n }]: { n: string }[] = await ds.query(
      'SELECT COUNT(*) n FROM treasuries WHERE branch_id = ? AND account_id = ? AND is_active = 1 AND deleted_at IS NULL',
      [row.branch_id, ta.account_id],
    );
    expect(Number(n)).toBe(1);

    // Another branch with its own treasury on the SAME GL account.
    const stamp = Date.now();
    const [{ company_id }]: { company_id: string }[] = await ds.query('SELECT company_id FROM branches WHERE id = ?', [row.branch_id]);
    const branch = await ds.getRepository(Branch).save(ds.getRepository(Branch).create({ code: `E2E-BR-${stamp}`, name: 'فرع e2e خزنة', companyId: company_id, isActive: true }));
    extraBranch = branch.id;
    const tb = await ds.getRepository(Treasury).save(
      ds.getRepository(Treasury).create({ code: `E2E-PT-${stamp}`, name: 'خزنة e2e فرع آخر', branchId: branch.id, accountId: ta.account_id, isActive: true }),
    );
    extraTreasuries.push(tb.id);

    const invoices = app.get(PurchaseInvoiceService);
    const posting = app.get(PurchaseInvoicePostingService);
    const reverse = { reason: 'e2e', reversalDate: today, accountingPeriodId: period.id } as never;
    const cashPurchase = async (cash: Record<string, unknown>) => {
      const inv = await invoices.create(
        {
          supplierId: supplier.id,
          invoiceDate: today,
          branchId: row.branch_id,
          warehouseId: row.warehouse_id,
          fiscalYearId: period.fiscal_year_id,
          accountingPeriodId: period.id,
          paymentType: 'cash',
          notes: 'e2e cash treasury',
          items: [{ productId: row.product_id, quantity: 2, unitPrice: 50, vatRate: 0 }],
          ...cash,
        } as never,
        admin.id,
        null,
      );
      return inv;
    };

    // 1) GL account only → the branch's own treasury (not the other branch's).
    const legacy = await cashPurchase({ cashAccountId: ta.account_id });
    expect(legacy.treasuryId).toBeNull();
    await posting.post(legacy.id, admin.id, null);
    let m = await moved(legacy.id);
    near(m.get(ta.id)?.out ?? 0, 100);
    expect(m.has(tb.id)).toBe(false);

    // 2) Treasury picked (the other branch's) → paid from it; the GL account follows.
    const picked = await cashPurchase({ treasuryId: tb.id });
    expect(picked.treasuryId).toBe(tb.id);
    expect(picked.cashAccountId).toBe(ta.account_id);
    await posting.post(picked.id, admin.id, null);
    near((await moved(picked.id)).get(tb.id)?.out ?? 0, 100);

    // Its purchase return refunds into the same treasury, and so does its reversal.
    const items = (await invoices.findOne(picked.id)).items;
    const ret = await app.get(PurchaseReturnService).create(
      { purchaseInvoiceId: picked.id, returnDate: today, fiscalYearId: period.fiscal_year_id, accountingPeriodId: period.id, items: [{ purchaseInvoiceItemId: items[0].id, quantity: 1 }] } as never,
      admin.id,
      null,
    );
    expect(ret.treasuryId).toBe(tb.id);
    const returns = app.get(PurchaseReturnPostingService);
    await returns.post(ret.id, admin.id, null);
    near((await moved(ret.id)).get(tb.id)?.in ?? 0, 50);
    await returns.reverse(ret.id, reverse, admin.id, null);
    m = await moved(ret.id);
    near(m.get(tb.id)?.in ?? 0, 50);
    near(m.get(tb.id)?.out ?? 0, 50);
    expect(m.size).toBe(1);

    // 3) A second treasury of the branch on that account → the GL account alone is ambiguous.
    const ta2 = await ds.getRepository(Treasury).save(
      ds.getRepository(Treasury).create({ code: `E2E-PT2-${stamp}`, name: 'خزنة e2e ثانية', branchId: row.branch_id, accountId: ta.account_id, isActive: true }),
    );
    extraTreasuries.push(ta2.id);
    const ambiguous = await cashPurchase({ cashAccountId: ta.account_id });
    await expect(posting.post(ambiguous.id, admin.id, null)).rejects.toThrow(/اختر الخزنة/);

    // …but reversing the earlier one goes back to the treasury it really used.
    await posting.reverse(legacy.id, reverse, admin.id, null);
    m = await moved(legacy.id);
    near(m.get(ta.id)?.in ?? 0, 100);
    expect(m.size).toBe(1);

    await posting.reverse(picked.id, reverse, admin.id, null);
    m = await moved(picked.id);
    near(m.get(tb.id)?.in ?? 0, 100);
    expect(m.size).toBe(1);
  }, 90000);
});
