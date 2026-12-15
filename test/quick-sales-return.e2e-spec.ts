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
import { SalesReturnReason, SalesReturnSettlement } from '../src/modules/sales-return/enums/sales-return.enum';
import { SalesInvoicePostingService } from '../src/modules/sales-invoice/sales-invoice-posting.service';
import { SalesDeliveryPostingService } from '../src/modules/sales-delivery/sales-delivery-posting.service';

/**
 * WRITES to the database in .env (run on a dev copy only):
 *   QUICK_RETURN_DB_TEST=1 npm run test:e2e -- quick-sales-return
 * A quick sale paid through two treasuries, then two quick returns: the first
 * refunds from the invoice's own (first) treasury, the second from the one picked.
 * Checks the cashbooks, the stock, the invoice search and a reversal.
 * Then a credit invoice → delivery → return → reversal, checking the customer balance.
 * The documents stay behind as history (the credit invoice is reversed); the extra treasury is left inactive.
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

  // The customer statement rows a document wrote (customer_transactions).
  const statement = async (customerId: string, sourceId: string) => {
    const rows: { type: string; debit: string; credit: string }[] = await ds.query(
      'SELECT type, debit, credit FROM customer_transactions WHERE customer_id = ? AND source_id = ? ORDER BY created_at, id',
      [customerId, sourceId],
    );
    return rows.map((r) => ({ type: r.type, debit: Number(r.debit), credit: Number(r.credit) }));
  };
  const balance = async (customerId: string) => {
    const [r] = await ds.query('SELECT COALESCE(SUM(debit - credit),0) b FROM customer_transactions WHERE customer_id = ?', [customerId]);
    return Number(r.b);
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
    // The search shows the invoice date as a plain date (not a shifted UTC timestamp).
    const found = (await search({ search: invoice.invoiceNumber })).items.find((i) => i.id === invoice.id) as unknown as { invoiceDate: string };
    expect(found.invoiceDate).toBe(invoice.invoiceDate);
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
    // The customer statement shows the return and the refund paid back — net zero.
    const r1Rows = await statement(invoice.customerId, r1.id);
    expect(r1Rows).toEqual([
      { type: 'sales_return', debit: 0, credit: 100 },
      { type: 'payment', debit: 100, credit: 0 },
    ]);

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
    const r2Rows = await statement(invoice.customerId, r2.id);
    expect(r2Rows).toHaveLength(4);
    near(r2Rows.reduce((s, r) => s + r.debit - r.credit, 0), 0);
    expect(r2Rows.filter((r) => r.type === 'reversal')).toHaveLength(2);
    expect((await search({ search: invoice.invoiceNumber })).items.some((i) => i.id === invoice.id)).toBe(true);

    // Wrong branch / inactive treasury is refused.
    await ds.getRepository(Treasury).update(t2.id, { isActive: false });
    await expect(
      quick.createAndPost({ salesInvoiceId: invoice.id, treasuryId: t2.id, items: [{ salesInvoiceItemId: line.salesInvoiceItemId, quantity: 1 }] }, admin.id, null),
    ).rejects.toThrow(/غير نشطة/);
  }, 120000);
  it('a credit (آجل) invoice return lowers the customer balance', async () => {
    const today = businessToday();
    const [row]: { branch_id: string; warehouse_id: string; product_id: string }[] = await ds.query(
      `SELECT w.branch_id, ws.warehouse_id, ws.product_id FROM warehouse_stock ws
         JOIN warehouses w ON w.id = ws.warehouse_id AND w.is_active = 1 AND w.deleted_at IS NULL
         JOIN products p ON p.id = ws.product_id AND p.track_inventory = 1 AND p.product_type <> 'service' AND p.deleted_at IS NULL
        WHERE ws.quantity - ws.reserved_quantity >= 2 AND ws.avg_cost > 0 AND w.branch_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM stock_audit_sheets s WHERE s.warehouse_id = ws.warehouse_id AND s.status IN ('pending','counting','submitted') AND s.freeze_stock = 1 AND s.deleted_at IS NULL)
        LIMIT 1`,
    );
    const [period]: { id: string; fiscal_year_id: string }[] = await ds.query(
      'SELECT id, fiscal_year_id FROM accounting_periods WHERE start_date <= ? AND end_date >= ? AND is_closed = 0 LIMIT 1',
      [today, today],
    );
    const [customer]: { id: string }[] = await ds.query("SELECT id FROM customers WHERE deleted_at IS NULL AND is_active = 1 AND code <> 'QUICK-SALE' LIMIT 1");
    const [admin]: { id: string }[] = await ds.query("SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE r.code = 'ADMIN' AND u.deleted_at IS NULL LIMIT 1");
    expect(row && period && customer && admin).toBeTruthy();
    const header = { fiscalYearId: period.fiscal_year_id, accountingPeriodId: period.id };
    const start = await balance(customer.id);

    // Sell 2 × 500 on credit → the customer owes 1,000 more.
    const draft = await app.get(SalesInvoiceService).create(
      {
        ...header,
        customerId: customer.id,
        invoiceDate: today,
        branchId: row.branch_id,
        warehouseId: row.warehouse_id,
        paymentType: 'credit',
        notes: 'e2e credit return',
        items: [{ productId: row.product_id, warehouseId: row.warehouse_id, quantity: 2, unitPrice: 500, vatRate: 0 }],
      } as never,
      admin.id,
      null,
    );
    const invoice = await app.get(SalesInvoicePostingService).post(draft.id, admin.id, null);
    near(await balance(customer.id), start + 1000);

    // Deliver both units (returns bind to what was delivered).
    const [order]: { id: string; item_id: string }[] = await ds.query(
      `SELECT d.id, i.id item_id FROM sales_deliveries d JOIN sales_delivery_items i ON i.sales_delivery_id = d.id
        WHERE d.sales_invoice_id = ? AND d.deleted_at IS NULL LIMIT 1`,
      [invoice.id],
    );
    await app.get(SalesDeliveryPostingService).confirmLine(order.id, order.item_id, 2, today, admin.id, null);

    // Return one unit → the balance drops by 500.
    const returns = app.get(SalesReturnService);
    const line = (await returns.returnableItems(invoice.id)).lines[0];
    const draftReturn = await returns.create(
      { ...header, salesInvoiceId: invoice.id, returnDate: today, items: [{ salesInvoiceItemId: line.salesInvoiceItemId, quantity: 1 }] } as never,
      admin.id,
      null,
    );
    const posting = app.get(SalesReturnPostingService);
    const ret = await posting.post(draftReturn.id, admin.id, null);
    expect(await statement(customer.id, ret.id)).toEqual([{ type: 'sales_return', debit: 0, credit: 500 }]);
    near(await balance(customer.id), start + 500);

    // Reversing the return puts the 500 back.
    await posting.reverse(ret.id, { reversalDate: today, reason: 'e2e', accountingPeriodId: period.id } as never, admin.id, null);
    near(await balance(customer.id), start + 1000);

    // Clean up: undo the delivery, then the invoice → the customer is back where they started.
    await app.get(SalesDeliveryPostingService).reverseLine(order.id, order.item_id, today, admin.id, null);
    await app.get(SalesInvoicePostingService).reverse(invoice.id, { reason: 'e2e', reversalDate: today, accountingPeriodId: period.id } as never, admin.id, null);
    near(await balance(customer.id), start);
  }, 120000);
  it('a cash return can be taken off the customer balance (خصم من رصيد العميل)', async () => {
    const today = businessToday();
    const [row]: { branch_id: string; warehouse_id: string; product_id: string }[] = await ds.query(
      `SELECT w.branch_id, ws.warehouse_id, ws.product_id FROM warehouse_stock ws
         JOIN warehouses w ON w.id = ws.warehouse_id AND w.is_active = 1 AND w.deleted_at IS NULL
         JOIN products p ON p.id = ws.product_id AND p.track_inventory = 1 AND p.product_type <> 'service' AND p.deleted_at IS NULL
        WHERE ws.quantity - ws.reserved_quantity >= 2 AND ws.avg_cost > 0 AND w.branch_id IS NOT NULL
          AND EXISTS (SELECT 1 FROM treasuries t WHERE t.branch_id = w.branch_id AND t.is_active = 1 AND t.deleted_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM stock_audit_sheets s WHERE s.warehouse_id = ws.warehouse_id AND s.status IN ('pending','counting','submitted') AND s.freeze_stock = 1 AND s.deleted_at IS NULL)
        LIMIT 1`,
    );
    const [t1]: { id: string; account_id: string }[] = await ds.query(
      'SELECT id, account_id FROM treasuries WHERE branch_id = ? AND is_active = 1 AND deleted_at IS NULL ORDER BY code LIMIT 1',
      [row.branch_id],
    );
    const [customer]: { id: string }[] = await ds.query("SELECT id FROM customers WHERE deleted_at IS NULL AND is_active = 1 AND code <> 'QUICK-SALE' LIMIT 1");
    const [admin]: { id: string }[] = await ds.query("SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE r.code = 'ADMIN' AND u.deleted_at IS NULL LIMIT 1");
    const start = await balance(customer.id);

    // A cash quick sale to a registered customer: 2 × 300, paid → balance unchanged.
    const invoice = await app.get(QuickSaleService).createAndPost(
      {
        warehouseId: row.warehouse_id,
        branchId: row.branch_id,
        customerId: customer.id,
        payments: [{ cashAccountId: t1.account_id, treasuryId: t1.id, amount: 600 }],
        items: [{ productId: row.product_id, quantity: 2, unitPrice: 300 }],
      } as never,
      admin.id,
      null,
    );
    near(await balance(customer.id), start);
    const returns = app.get(SalesReturnService);
    const returnable = await returns.returnableItems(invoice.id);
    expect(returnable.invoice.canSettleOnBalance).toBe(true);
    const line = returnable.lines[0];

    // One unit back, taken off the balance: no cash leaves, the customer is credited 300.
    const quick = app.get(QuickSalesReturnService);
    await expect(
      quick.createAndPost(
        { salesInvoiceId: invoice.id, settlement: SalesReturnSettlement.CUSTOMER_BALANCE, treasuryId: t1.id, items: [{ salesInvoiceItemId: line.salesInvoiceItemId, quantity: 1 }] },
        admin.id,
        null,
      ),
    ).rejects.toThrow(/لا يحتاج خزنة/);
    const ret = await quick.createAndPost(
      { salesInvoiceId: invoice.id, settlement: SalesReturnSettlement.CUSTOMER_BALANCE, items: [{ salesInvoiceItemId: line.salesInvoiceItemId, quantity: 1 }] },
      admin.id,
      null,
    );
    expect(ret.paymentType).toBe('credit');
    expect(ret.treasuryId).toBeNull();
    expect(ret.cashAccountId).toBeNull();
    near((await cashbook(t1.id, ret.id)).out, 0);
    expect(await statement(customer.id, ret.id)).toEqual([{ type: 'sales_return', debit: 0, credit: 300 }]);
    near(await balance(customer.id), start - 300);
    // The journal credits the customer control account, tagged with the customer.
    const [ar] = await ds.query(
      `SELECT COALESCE(SUM(l.credit),0) c FROM journal_entry_lines l JOIN journal_entries e ON e.id = l.journal_entry_id
        WHERE e.source_type = 'sales_return' AND e.source_id = ? AND l.customer_id = ?`,
      [ret.id, customer.id],
    );
    near(Number(ar.c), 300);

    // Reversal gives the 300 back to the balance.
    await app.get(SalesReturnPostingService).reverse(ret.id, { reversalDate: today, reason: 'e2e', accountingPeriodId: ret.accountingPeriodId } as never, admin.id, null);
    near(await balance(customer.id), start);

    // The walk-in quick-sale customer has no balance to settle on.
    const walkIn = await app.get(QuickSaleService).createAndPost(
      {
        warehouseId: row.warehouse_id,
        branchId: row.branch_id,
        customerName: 'e2e walk-in',
        payments: [{ cashAccountId: t1.account_id, treasuryId: t1.id, amount: 300 }],
        items: [{ productId: row.product_id, quantity: 1, unitPrice: 300 }],
      } as never,
      admin.id,
      null,
    );
    const walkInReturnable = await returns.returnableItems(walkIn.id);
    expect(walkInReturnable.invoice.canSettleOnBalance).toBe(false);
    await expect(
      quick.createAndPost(
        { salesInvoiceId: walkIn.id, settlement: SalesReturnSettlement.CUSTOMER_BALANCE, items: [{ salesInvoiceItemId: walkInReturnable.lines[0].salesInvoiceItemId, quantity: 1 }] },
        admin.id,
        null,
      ),
    ).rejects.toThrow(/عميل البيع السريع/);
  }, 120000);
});
