import { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { PurchaseInvoiceService } from '../src/modules/purchase-invoice/purchase-invoice.service';
import { PurchaseInvoicePostingService } from '../src/modules/purchase-invoice/purchase-invoice-posting.service';
import { InventoryAdjustmentService } from '../src/modules/inventory-adjustment/inventory-adjustment.service';
import { InventoryAdjustmentPostingService } from '../src/modules/inventory-adjustment/inventory-adjustment-posting.service';
import { AdjustmentType } from '../src/modules/inventory-adjustment/enums/inventory-adjustment.enum';
import { businessToday } from '../src/common/utils/business-date.util';

/**
 * WRITES to the database in .env (run on a dev copy only):
 *   STOCK_GUARDS_DB_TEST=1 npm run test:e2e -- stock-negative-guards
 * C2: a purchase invoice whose goods partly left the warehouse can not be reversed;
 *     once they are back, the reversal takes them out at the purchase cost.
 * C3: a shortage adjustment can not take out more than the balance, and a surplus
 *     adjustment can not be reversed after its goods left.
 * Every document is reversed again, so the stock ends where it started.
 */
const enabled = process.env.STOCK_GUARDS_DB_TEST === '1';
const near = (a: number, b: number) => expect(Math.abs(a - b)).toBeLessThan(0.01);

(enabled ? describe : describe.skip)('negative-stock guards ↔ database (writes)', () => {
  let app: INestApplicationContext;
  let ds: DataSource;
  let row: { branch_id: string; warehouse_id: string; product_id: string; quantity: string; avg_cost: string };
  let period: { id: string; fiscal_year_id: string };
  let adminId: string;
  const today = businessToday();

  beforeAll(async () => {
    app = await NestFactory.createApplicationContext(AppModule, { logger: false });
    ds = app.get(DataSource);
    [row] = await ds.query(
      `SELECT w.branch_id, ws.warehouse_id, ws.product_id, ws.quantity, ws.avg_cost FROM warehouse_stock ws
         JOIN warehouses w ON w.id = ws.warehouse_id AND w.is_active = 1 AND w.deleted_at IS NULL
         JOIN products p ON p.id = ws.product_id AND p.track_inventory = 1 AND p.product_type <> 'service' AND p.deleted_at IS NULL
        WHERE ws.quantity >= 1 AND ws.avg_cost > 0 AND w.branch_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM stock_audit_sheets s WHERE s.warehouse_id = ws.warehouse_id AND s.status IN ('pending','counting','submitted') AND s.freeze_stock = 1 AND s.deleted_at IS NULL)
        LIMIT 1`,
    );
    [period] = await ds.query(
      'SELECT id, fiscal_year_id FROM accounting_periods WHERE start_date <= ? AND end_date >= ? AND is_closed = 0 LIMIT 1',
      [today, today],
    );
    const [admin]: { id: string }[] = await ds.query("SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE r.code = 'ADMIN' AND u.deleted_at IS NULL LIMIT 1");
    adminId = admin.id;
  }, 120000);

  afterAll(async () => {
    await app?.close();
  });

  const stock = async () => {
    const [r] = await ds.query('SELECT quantity, avg_cost FROM warehouse_stock WHERE warehouse_id = ? AND product_id = ?', [row.warehouse_id, row.product_id]);
    return { qty: Number(r?.quantity ?? 0), avg: Number(r?.avg_cost ?? 0) };
  };
  const reverseDto = { reason: 'e2e', reversalDate: today, get accountingPeriodId() { return period.id; } };

  const adjustment = async (type: AdjustmentType, quantity: number, unitCost?: number) => {
    const adj = await app.get(InventoryAdjustmentService).create(
      {
        adjustmentDate: today,
        warehouseId: row.warehouse_id,
        branchId: row.branch_id,
        fiscalYearId: period.fiscal_year_id,
        accountingPeriodId: period.id,
        notes: 'e2e negative-stock guard',
        items: [{ productId: row.product_id, adjustmentType: type, quantity, unitCost }],
      } as never,
      adminId,
      null,
    );
    return adj;
  };
  const posting = () => app.get(InventoryAdjustmentPostingService);

  it('C3: shortage above the balance and reversing a consumed surplus are refused', async () => {
    expect(row).toBeDefined();
    expect(period).toBeDefined();
    const start = await stock();

    // Shortage of balance + 1 → refused, the draft stays a draft.
    const tooMuch = await adjustment(AdjustmentType.DECREASE, start.qty + 1);
    await expect(posting().post(tooMuch.id, adminId, null)).rejects.toThrow(/أكبر من الرصيد/);
    near((await stock()).qty, start.qty);

    // Surplus of 2, then a shortage that takes them out again.
    const surplus = await adjustment(AdjustmentType.INCREASE, 2, start.avg);
    await posting().post(surplus.id, adminId, null);
    const shortage = await adjustment(AdjustmentType.DECREASE, start.qty + 1);
    await posting().post(shortage.id, adminId, null);
    near((await stock()).qty, 1);

    // The surplus' goods are gone → its reversal is refused.
    await expect(posting().reverse(surplus.id, reverseDto as never, adminId, null)).rejects.toThrow(/لم يعد في المخزن/);

    // Undo in order: everything back where it started.
    await posting().reverse(shortage.id, reverseDto as never, adminId, null);
    await posting().reverse(surplus.id, reverseDto as never, adminId, null);
    near((await stock()).qty, start.qty);
  }, 60000);

  it('C2: a purchase invoice whose goods left can not be reversed; otherwise it leaves at purchase cost', async () => {
    const [supplier]: { id: string }[] = await ds.query('SELECT id FROM suppliers WHERE deleted_at IS NULL LIMIT 1');
    expect(supplier).toBeDefined();
    const start = await stock();
    // A price far from the average, so an average-cost reversal would show.
    const price = Math.round(start.avg * 3 + 7);

    const invoice = await app.get(PurchaseInvoiceService).create(
      {
        supplierId: supplier.id,
        invoiceDate: today,
        branchId: row.branch_id,
        warehouseId: row.warehouse_id,
        fiscalYearId: period.fiscal_year_id,
        accountingPeriodId: period.id,
        paymentType: 'credit',
        notes: 'e2e negative-stock guard',
        items: [{ productId: row.product_id, quantity: 3, unitPrice: price, vatRate: 0 }],
      } as never,
      adminId,
      null,
    );
    const invoicePosting = app.get(PurchaseInvoicePostingService);
    await invoicePosting.post(invoice.id, adminId, null);
    near((await stock()).qty, start.qty + 3);

    // Part of the purchase leaves (balance − 2 remains < 3).
    const shortage = await adjustment(AdjustmentType.DECREASE, start.qty + 1);
    await posting().post(shortage.id, adminId, null);
    await expect(invoicePosting.reverse(invoice.id, reverseDto as never, adminId, null)).rejects.toThrow(/لم يعد في المخزن/);
    near((await stock()).qty, 2);

    // Goods back → the reversal goes through, at the purchase cost.
    await posting().reverse(shortage.id, reverseDto as never, adminId, null);
    await invoicePosting.reverse(invoice.id, reverseDto as never, adminId, null);
    const end = await stock();
    near(end.qty, start.qty);
    const [mv]: { unit_cost: string }[] = await ds.query(
      "SELECT unit_cost FROM stock_movements WHERE source_id = ? AND direction = 'out' ORDER BY created_at DESC LIMIT 1",
      [invoice.id],
    );
    near(Number(mv.unit_cost), price);
    // The average of what is left is the one before the purchase.
    expect(Math.abs(end.avg - start.avg)).toBeLessThan(Math.max(0.05, start.avg * 0.001));
  }, 60000);
});
