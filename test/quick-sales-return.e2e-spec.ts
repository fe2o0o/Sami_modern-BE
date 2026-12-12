import { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { QuickSaleService } from '../src/modules/sales-invoice/quick-sale.service';
import { SalesInvoiceService } from '../src/modules/sales-invoice/sales-invoice.service';
import { QuickSalesReturnService } from '../src/modules/sales-return/quick-sales-return.service';
import { SalesReturnService } from '../src/modules/sales-return/sales-return.service';
import { SalesReturnPostingService } from '../src/modules/sales-return/sales-return-posting.service';
import { businessToday } from '../src/common/utils/business-date.util';
import { Treasury } from '../src/modules/treasury/entities/treasury.entity';
import { SalesReturnReason } from '../src/modules/sales-return/enums/sales-return.enum';

/**
 * WRITES to the database in .env (run on a dev copy only):
 *   QUICK_RETURN_DB_TEST=1 npm run test:e2e -- quick-sales-return
 * A quick sale paid through two treasuries, then two quick returns: the first
 * refunds from the invoice's own (first) treasury, the second from the one picked.
 * Checks the cashbooks, the stock, the invoice search and a reversal.
 * The documents stay behind as history; the extra treasury is left inactive.
 */
const enabled = process.env.QUICK_RETURN_DB_TEST === '1';
const near = (a: number, b: number) => expect(Math.abs(a - b)).toBeLessThan(0.01);

(enabled ? describe : describe.skip)('quick sales return ↔ database (writes)', () => {
  let app: INestApplicationContext;
  let ds: DataSource;

  beforeAll(async () => {
    app = await NestFactory.createApplicationContext(AppModule, { logger: false });
    ds = app.get(DataSource);
  }, 120000);

  afterAll(async () => {
    await app?.close();
  });

  const qtyOf = async (warehouseId: string, productId: string) => {
    const [r] = await ds.query('SELECT quantity FROM warehouse_stock WHERE warehouse_id = ? AND product_id = ?', [warehouseId, productId]);
    return Number(r?.quantity ?? 0);
  };
  const cashbook = async (treasuryId: string, sourceId: string) => {
    const [r] = await ds.query(
      'SELECT COALESCE(SUM(debit),0) d, COALESCE(SUM(credit),0) c FROM treasury_transactions WHERE treasury_id = ? AND source_id = ? AND deleted_at IS NULL',
      [treasuryId, sourceId],
    );
    return { in: Number(r.d), out: Number(r.c) };
  };

  it('refunds from the right treasury and restocks', async () => {
    // A branch with an active treasury and a warehouse holding a stock item.
    const [row]: { branch_id: string; warehouse_id: string; product_id: string }[] = await ds.query(
      `SELECT w.branch_id, ws.warehouse_id, ws.product_id FROM warehouse_stock ws
         JOIN warehouses w ON w.id = ws.warehouse_id AND w.is_active = 1 AND w.deleted_at IS NULL
         JOIN products p ON p.id = ws.product_id AND p.track_inventory = 1 AND p.product_type <> 'service' AND p.deleted_at IS NULL
        WHERE ws.quantity >= 3 AND ws.avg_cost > 0 AND w.branch_id IS NOT NULL
          AND EXISTS (SELECT 1 FROM treasuries t WHERE t.branch_id = w.branch_id AND t.is_active = 1 AND t.deleted_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM stock_audit_sheets s WHERE s.warehouse_id = ws.warehouse_id AND s.status IN ('pending','counting','submitted') AND s.freeze_stock = 1 AND s.deleted_at IS NULL)
        LIMIT 1`,
    );
    expect(row).toBeDefined();
    const [t1]: { id: string; account_id: string }[] = await ds.query(
      'SELECT id, account_id FROM treasuries WHERE branch_id = ? AND is_active = 1 AND deleted_at IS NULL ORDER BY code LIMIT 1',
      [row.branch_id],
    );
    // A second treasury on the SAME GL account — the case the GL account alone cannot
    // tell apart — in ANOTHER branch when there is one (refunds may leave any active treasury).
    const [other]: { id: string }[] = await ds.query('SELECT id FROM branches WHERE id <> ? AND deleted_at IS NULL LIMIT 1', [row.branch_id]);
    const created = await ds.getRepository(Treasury).save(
      ds.getRepository(Treasury).create({ code: `E2E-QR-${Date.now()}`, name: 'خزنة e2e مرتجع', branchId: other?.id ?? row.branch_id, accountId: t1.account_id, isActive: true }),
    );
    const t2 = { id: created.id, account_id: t1.account_id };
    const [admin]: { id: string }[] = await ds.query("SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE r.code = 'ADMIN' AND u.deleted_at IS NULL LIMIT 1");
    const stockBefore = await qtyOf(row.warehouse_id, row.product_id);

    // Quick sale: 3 × 100 = 300, paid 100 from t1 and 200 from t2.
    const invoice = await app.get(QuickSaleService).createAndPost(
      {
        warehouseId: row.warehouse_id,
        branchId: row.branch_id,
        customerName: 'e2e مرتجع سريع',
        customerMobile: '01000000999',
        payments: [
          { cashAccountId: t1.account_id, treasuryId: t1.id, amount: 100 },
          { cashAccountId: t2.account_id, treasuryId: t2.id, amount: 200 },
        ],
        items: [{ productId: row.product_id, quantity: 3, unitPrice: 100 }],
      } as never,
      admin.id,
      null,
    );
    near(await qtyOf(row.warehouse_id, row.product_id), stockBefore - 3);

    // Invoice list «نوع البيع» filter.
    const listed = async (saleKind: string) =>
      ((await app.get(SalesInvoiceService).findAll({ page: 1, perPage: 50, skip: 0, search: invoice.invoiceNumber, saleKind } as never, null)) as unknown as {
        items: { id: string }[];
      }).items.some((i) => i.id === invoice.id);
    expect(await listed('quick')).toBe(true);
    expect(await listed('regular')).toBe(false);

    const returns = app.get(SalesReturnService);
    const search = (q: Record<string, unknown>) =>
      returns.returnableInvoices({ page: 1, perPage: 50, skip: 0, ...q } as never, null) as unknown as Promise<{ items: { id: string }[] }>;
    expect((await search({ search: '01000000999', quickOnly: true })).items.some((i) => i.id === invoice.id)).toBe(true);
    expect((await search({ search: invoice.invoiceNumber })).items.some((i) => i.id === invoice.id)).toBe(true);
    expect((await search({ search: invoice.invoiceNumber, dateTo: '2000-01-01' })).items.some((i) => i.id === invoice.id)).toBe(false);

    const returnable = await returns.returnableItems(invoice.id);
    expect(returnable.invoice.refundSource).toMatchObject({ treasuryId: t1.id });
    const line = returnable.lines[0];
    near(line.remainingQuantity, 3);

    // 1) One unit back, default source → the invoice's first treasury (t1).
    const quick = app.get(QuickSalesReturnService);
    const r1 = await quick.createAndPost({ salesInvoiceId: invoice.id, reason: SalesReturnReason.WRONG_SIZE, items: [{ salesInvoiceItemId: line.salesInvoiceItemId, quantity: 1 }] }, admin.id, null);
    expect(r1.status).toBe('posted');
    expect(r1.treasuryId).toBe(t1.id);
    expect(r1.reason).toBe('wrong_size');
    near(r1.totalAmount, 100);
    near((await cashbook(t1.id, r1.id)).out, 100);
    near((await cashbook(t2.id, r1.id)).out, 0);
    near(await qtyOf(row.warehouse_id, row.product_id), stockBefore - 2);

    // Too much → rejected, and no draft left behind.
    await expect(
      quick.createAndPost({ salesInvoiceId: invoice.id, items: [{ salesInvoiceItemId: line.salesInvoiceItemId, quantity: 5 }] }, admin.id, null),
    ).rejects.toThrow(/تتجاوز/);

    // 2) The rest, refunded from t2 (picked).
    const r2 = await quick.createAndPost(
      { salesInvoiceId: invoice.id, treasuryId: t2.id, items: [{ salesInvoiceItemId: line.salesInvoiceItemId, quantity: 2 }] },
      admin.id,
      null,
    );
    expect(r2.treasuryId).toBe(t2.id);
    expect(r2.cashAccountId).toBe(t2.account_id);
    near((await cashbook(t2.id, r2.id)).out, 200);
    near((await cashbook(t1.id, r2.id)).out, 0);
    near(await qtyOf(row.warehouse_id, row.product_id), stockBefore);
    const detail = await returns.findOneDetailed(r2.id, null);
    expect(detail.refundAccountName).toBeTruthy();

    // Fully returned → gone from the search; no orphan drafts on the invoice.
    expect((await search({ search: invoice.invoiceNumber })).items.some((i) => i.id === invoice.id)).toBe(false);
    const [drafts] = await ds.query("SELECT COUNT(*) n FROM sales_returns WHERE sales_invoice_id = ? AND status = 'draft' AND deleted_at IS NULL", [invoice.id]);
    expect(Number(drafts.n)).toBe(0);

    // Reversal puts the cash back into the same treasury.
    await app.get(SalesReturnPostingService).reverse(r2.id, { reversalDate: businessToday(), reason: 'e2e', accountingPeriodId: r2.accountingPeriodId } as never, admin.id, null);
    near((await cashbook(t2.id, r2.id)).in, 200);
    expect((await search({ search: invoice.invoiceNumber })).items.some((i) => i.id === invoice.id)).toBe(true);

    // Wrong branch / inactive treasury is refused.
    await ds.getRepository(Treasury).update(t2.id, { isActive: false });
    await expect(
      quick.createAndPost({ salesInvoiceId: invoice.id, treasuryId: t2.id, items: [{ salesInvoiceItemId: line.salesInvoiceItemId, quantity: 1 }] }, admin.id, null),
    ).rejects.toThrow(/غير نشطة/);
  }, 120000);
});
