import { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { ProductService } from '../src/modules/product/product.service';
import { ProductType } from '../src/modules/product/enums/product-type.enum';
import { InventoryAdjustmentService } from '../src/modules/inventory-adjustment/inventory-adjustment.service';
import { InventoryAdjustmentPostingService } from '../src/modules/inventory-adjustment/inventory-adjustment-posting.service';
import { AdjustmentType } from '../src/modules/inventory-adjustment/enums/inventory-adjustment.enum';
import { businessToday } from '../src/common/utils/business-date.util';

/**
 * Test data for the DB e2e suites — WRITES to the database in .env (dev copy only):
 *   E2E_FIXTURES=1 npx jest --config ./test/jest-e2e.json e2e-fixtures
 *
 * Several suites need stocked products (quick-sales-return: ≥ 3 units and drains
 * 2 per run; stock-audit: two products with > 2 units in one warehouse). This
 * makes sure the products «E2E test product 1..3» (found by English name — codes
 * may be auto-generated) exist and hold at least MIN units in the
 * default (or first) warehouse, topping them up to TARGET through a real posted
 * surplus adjustment (stock movement + journal entry), so the books stay whole.
 * Safe to run again: existing products are reused, stock only topped up.
 */
const enabled = process.env.E2E_FIXTURES === '1';
const MIN = 20;
const TARGET = 50;
const PRODUCTS = [
  { code: 'E2E-STK-1', name: 'منتج اختبار 1', nameEn: 'E2E test product 1', cost: 500 },
  { code: 'E2E-STK-2', name: 'منتج اختبار 2', nameEn: 'E2E test product 2', cost: 800 },
  { code: 'E2E-STK-3', name: 'منتج اختبار 3', nameEn: 'E2E test product 3', cost: 1200 },
];

(enabled ? describe : describe.skip)('e2e fixtures ↔ database (writes)', () => {
  let app: INestApplicationContext;
  let ds: DataSource;

  beforeAll(async () => {
    app = await NestFactory.createApplicationContext(AppModule, { logger: false });
    ds = app.get(DataSource);
  }, 120000);

  afterAll(async () => {
    await app?.close();
  });

  it('stocked test products exist', async () => {
    const today = businessToday();
    const [wh]: { id: string; branch_id: string }[] = await ds.query(
      `SELECT id, branch_id FROM warehouses WHERE is_active = 1 AND deleted_at IS NULL AND branch_id IS NOT NULL
        ORDER BY is_default DESC, created_at LIMIT 1`,
    );
    const [period]: { id: string; fiscal_year_id: string }[] = await ds.query(
      'SELECT id, fiscal_year_id FROM accounting_periods WHERE start_date <= ? AND end_date >= ? AND is_closed = 0 LIMIT 1',
      [today, today],
    );
    const [admin]: { id: string }[] = await ds.query(
      "SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE r.code = 'ADMIN' AND u.deleted_at IS NULL LIMIT 1",
    );
    // Category / unit borrowed from an existing finished product (accounts resolve as for it).
    const [like]: { category_id: string | null; unit_id: string | null }[] = await ds.query(
      "SELECT category_id, unit_id FROM products WHERE deleted_at IS NULL AND track_inventory = 1 AND product_type = 'finished_product' ORDER BY code LIMIT 1",
    );
    expect(wh).toBeDefined();
    expect(period).toBeDefined();
    expect(admin).toBeDefined();

    const products = app.get(ProductService);
    const topUps: { productId: string; adjustmentType: AdjustmentType; quantity: number; unitCost: number }[] = [];
    for (const p of PRODUCTS) {
      let [row]: { id: string }[] = await ds.query('SELECT id FROM products WHERE name_en = ? AND deleted_at IS NULL', [p.nameEn]);
      if (!row) {
        const created = await products.create({
          code: p.code, // used only when automatic product codes are off
          name: p.name,
          nameEn: p.nameEn,
          productType: ProductType.FINISHED_PRODUCT,
          trackInventory: true,
          categoryId: like?.category_id ?? null,
          unitId: like?.unit_id ?? null,
          costPrice: p.cost,
          sellingPrice: Math.round(p.cost * 1.5),
          isActive: true,
        } as never);
        row = { id: created.id };
      }
      const [st]: { quantity: string; reserved_quantity: string }[] = await ds.query(
        'SELECT quantity, reserved_quantity FROM warehouse_stock WHERE warehouse_id = ? AND product_id = ?',
        [wh.id, row.id],
      );
      const free = Number(st?.quantity ?? 0) - Number(st?.reserved_quantity ?? 0);
      if (free < MIN) {
        topUps.push({ productId: row.id, adjustmentType: AdjustmentType.INCREASE, quantity: TARGET - Math.max(0, free), unitCost: p.cost });
      }
    }

    if (topUps.length) {
      const adj = await app.get(InventoryAdjustmentService).create(
        {
          adjustmentDate: today,
          warehouseId: wh.id,
          branchId: wh.branch_id,
          fiscalYearId: period.fiscal_year_id,
          accountingPeriodId: period.id,
          notes: 'e2e fixtures — stock for the DB test suites',
          items: topUps,
        } as never,
        admin.id,
        null,
      );
      await app.get(InventoryAdjustmentPostingService).post(adj.id, admin.id, null);
    }

    const rows: { quantity: string }[] = await ds.query(
      `SELECT ws.quantity FROM warehouse_stock ws JOIN products p ON p.id = ws.product_id
        WHERE ws.warehouse_id = ? AND p.name_en IN (?) AND p.deleted_at IS NULL`,
      [wh.id, PRODUCTS.map((p) => p.nameEn)],
    );
    expect(rows).toHaveLength(PRODUCTS.length);
    for (const r of rows) expect(Number(r.quantity)).toBeGreaterThanOrEqual(MIN);
  }, 120000);
});
