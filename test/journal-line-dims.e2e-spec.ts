import { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { VoucherService } from '../src/modules/voucher/voucher.service';
import { VoucherPostingService } from '../src/modules/voucher/voucher-posting.service';
import { PurchaseInvoiceService } from '../src/modules/purchase-invoice/purchase-invoice.service';
import { PurchaseInvoicePostingService } from '../src/modules/purchase-invoice/purchase-invoice-posting.service';
import { businessToday } from '../src/common/utils/business-date.util';

/**
 * WRITES to the database in .env (run on a dev copy only):
 *   LINE_DIMS_DB_TEST=1 npx jest --config ./test/jest-e2e.json journal-line-dims
 * H1 / M4: the system journal lines carry their dimensions —
 *  - voucher: the cash line names the treasury, the control line the customer /
 *    supplier; a direct transfer names both parties; reversals keep all of it;
 *  - cash purchase naming only its GL account: the cash line names the treasury
 *    the money actually left (resolved), and so does its reversal;
 *  - credit purchase: the reversal's control line keeps the supplier.
 * Every document is reversed again.
 */
const enabled = process.env.LINE_DIMS_DB_TEST === '1';

interface LineRow {
  account_id: string;
  debit: string;
  credit: string;
  customer_id: string | null;
  supplier_id: string | null;
  treasury_id: string | null;
  bank_account_id: string | null;
}

(enabled ? describe : describe.skip)(
  'journal line dimensions ↔ database (writes)',
  () => {
    let app: INestApplicationContext;
    let ds: DataSource;
    const today = businessToday();
    let ctx: {
      branchId: string;
      warehouseId: string;
      productId: string;
      treasury: { id: string; account_id: string };
      period: { id: string; fiscal_year_id: string };
      customerId: string;
      supplierId: string;
      adminId: string;
      custControl: string;
      suppControl: string;
    };

    beforeAll(async () => {
      app = await NestFactory.createApplicationContext(AppModule, {
        logger: false,
      });
      ds = app.get(DataSource);
      const [row]: {
        branch_id: string;
        warehouse_id: string;
        product_id: string;
      }[] = await ds.query(
        `SELECT w.branch_id, w.id warehouse_id, p.id product_id FROM warehouses w
         JOIN products p ON p.track_inventory = 1 AND p.product_type <> 'service' AND p.deleted_at IS NULL AND p.is_active = 1
        WHERE w.is_active = 1 AND w.deleted_at IS NULL AND w.branch_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM stock_audit_sheets s WHERE s.warehouse_id = w.id AND s.status IN ('pending','counting','submitted') AND s.freeze_stock = 1 AND s.deleted_at IS NULL)
        LIMIT 1`,
      );
      // A treasury that is the only active one on its account in the branch (so a
      // purchase naming only the account resolves to it).
      const [treasury]: { id: string; account_id: string }[] = await ds.query(
        `SELECT t.id, t.account_id FROM treasuries t
        WHERE t.branch_id = ? AND t.is_active = 1 AND t.deleted_at IS NULL
          AND (SELECT COUNT(*) FROM treasuries x WHERE x.account_id = t.account_id AND x.branch_id = t.branch_id AND x.is_active = 1 AND x.deleted_at IS NULL) = 1
        ORDER BY t.code LIMIT 1`,
        [row.branch_id],
      );
      const [period]: { id: string; fiscal_year_id: string }[] = await ds.query(
        'SELECT id, fiscal_year_id FROM accounting_periods WHERE start_date <= ? AND end_date >= ? AND is_closed = 0 LIMIT 1',
        [today, today],
      );
      const [customer]: { id: string }[] = await ds.query(
        'SELECT id FROM customers WHERE deleted_at IS NULL AND is_active = 1 LIMIT 1',
      );
      const [supplier]: { id: string }[] = await ds.query(
        'SELECT id FROM suppliers WHERE deleted_at IS NULL AND is_active = 1 LIMIT 1',
      );
      const [admin]: { id: string }[] = await ds.query(
        "SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE r.code = 'ADMIN' AND u.deleted_at IS NULL LIMIT 1",
      );
      const [s]: { c: string; s: string }[] = await ds.query(
        'SELECT customer_control_account_id c, supplier_control_account_id s FROM accounting_settings LIMIT 1',
      );
      expect(
        row &&
          treasury &&
          period &&
          customer &&
          supplier &&
          admin &&
          s?.c &&
          s?.s,
      ).toBeTruthy();
      ctx = {
        branchId: row.branch_id,
        warehouseId: row.warehouse_id,
        productId: row.product_id,
        treasury,
        period,
        customerId: customer.id,
        supplierId: supplier.id,
        adminId: admin.id,
        custControl: s.c,
        suppControl: s.s,
      };
    }, 120000);

    afterAll(async () => {
      await app?.close();
    });

    const lines = (jeId: string | null): Promise<LineRow[]> =>
      ds.query(
        'SELECT account_id, debit, credit, customer_id, supplier_id, treasury_id, bank_account_id FROM journal_entry_lines WHERE journal_entry_id = ? ORDER BY line_number',
        [jeId],
      );
    const on = (rows: LineRow[], accountId: string) =>
      rows.filter((r) => r.account_id === accountId);
    const reverseDto = () => ({
      reason: 'e2e',
      reversalDate: today,
      accountingPeriodId: ctx.period.id,
    });

    it('voucher: treasury on the cash line, customer on the control line, kept by the reversal', async () => {
      const vouchers = app.get(VoucherService);
      const posting = app.get(VoucherPostingService);
      const v = await vouchers.create(
        {
          type: 'receipt',
          voucherDate: today,
          partyType: 'customer',
          partyId: ctx.customerId,
          paymentMethod: 'treasury',
          treasuryId: ctx.treasury.id,
          amount: 37,
          fiscalYearId: ctx.period.fiscal_year_id,
          accountingPeriodId: ctx.period.id,
          branchId: ctx.branchId,
          notes: 'e2e line dims',
        } as never,
        ctx.adminId,
        null,
      );
      const posted = await posting.post(v.id, ctx.adminId, null);
      const je = await lines(posted.journalEntryId);
      expect(on(je, ctx.treasury.account_id)[0].treasury_id).toBe(
        ctx.treasury.id,
      );
      expect(on(je, ctx.custControl)[0].customer_id).toBe(ctx.customerId);

      const reversed = await posting.reverse(
        v.id,
        reverseDto(),
        ctx.adminId,
        null,
      );
      const rev = await lines(reversed.reversalJournalEntryId);
      expect(on(rev, ctx.treasury.account_id)[0].treasury_id).toBe(
        ctx.treasury.id,
      );
      expect(on(rev, ctx.custControl)[0].customer_id).toBe(ctx.customerId);
    }, 60000);

    it('direct transfer: supplier on the supplier-control line, customer on the customer-control line', async () => {
      const vouchers = app.get(VoucherService);
      const posting = app.get(VoucherPostingService);
      const v = await vouchers.create(
        {
          type: 'receipt',
          voucherDate: today,
          partyType: 'customer',
          partyId: ctx.customerId,
          paymentMethod: 'direct',
          counterpartyId: ctx.supplierId,
          amount: 23,
          fiscalYearId: ctx.period.fiscal_year_id,
          accountingPeriodId: ctx.period.id,
          branchId: ctx.branchId,
          notes: 'e2e line dims direct',
        } as never,
        ctx.adminId,
        null,
      );
      const posted = await posting.post(v.id, ctx.adminId, null);
      const je = await lines(posted.journalEntryId);
      expect(on(je, ctx.suppControl)[0].supplier_id).toBe(ctx.supplierId);
      expect(on(je, ctx.custControl)[0].customer_id).toBe(ctx.customerId);
      const reversed = await posting.reverse(
        v.id,
        reverseDto(),
        ctx.adminId,
        null,
      );
      const rev = await lines(reversed.reversalJournalEntryId);
      expect(on(rev, ctx.suppControl)[0].supplier_id).toBe(ctx.supplierId);
      expect(on(rev, ctx.custControl)[0].customer_id).toBe(ctx.customerId);
    }, 60000);

    it('purchases: the resolved treasury on the cash line, the supplier kept by reversals', async () => {
      const invoices = app.get(PurchaseInvoiceService);
      const posting = app.get(PurchaseInvoicePostingService);
      const purchase = (extra: Record<string, unknown>) =>
        invoices.create(
          {
            supplierId: ctx.supplierId,
            invoiceDate: today,
            branchId: ctx.branchId,
            warehouseId: ctx.warehouseId,
            fiscalYearId: ctx.period.fiscal_year_id,
            accountingPeriodId: ctx.period.id,
            notes: 'e2e line dims',
            items: [
              {
                productId: ctx.productId,
                quantity: 1,
                unitPrice: 41,
                vatRate: 0,
              },
            ],
            ...extra,
          },
          ctx.adminId,
          null,
        );

      // Cash, naming only the GL account: the line gets the treasury it was paid from.
      const cash = await purchase({
        paymentType: 'cash',
        cashAccountId: ctx.treasury.account_id,
      });
      expect(cash.treasuryId).toBeNull();
      const postedCash = await posting.post(cash.id, ctx.adminId, null);
      const cashLine = on(
        await lines(postedCash.journalEntryId),
        ctx.treasury.account_id,
      ).find((l) => Number(l.credit) > 0)!;
      expect(cashLine.treasury_id).toBe(ctx.treasury.id);
      const revCash = await posting.reverse(
        cash.id,
        reverseDto(),
        ctx.adminId,
        null,
      );
      const revCashLine = on(
        await lines(revCash.reversalJournalEntryId),
        ctx.treasury.account_id,
      ).find((l) => Number(l.debit) > 0)!;
      expect(revCashLine.treasury_id).toBe(ctx.treasury.id);

      // Credit: the reversal's supplier-control line keeps the supplier.
      const credit = await purchase({ paymentType: 'credit' });
      const postedCredit = await posting.post(credit.id, ctx.adminId, null);
      expect(
        on(await lines(postedCredit.journalEntryId), ctx.suppControl)[0]
          .supplier_id,
      ).toBe(ctx.supplierId);
      const revCredit = await posting.reverse(
        credit.id,
        reverseDto(),
        ctx.adminId,
        null,
      );
      expect(
        on(await lines(revCredit.reversalJournalEntryId), ctx.suppControl)[0]
          .supplier_id,
      ).toBe(ctx.supplierId);
    }, 90000);
  },
);
