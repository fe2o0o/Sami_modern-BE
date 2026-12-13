import { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { SalesInvoiceService } from '../src/modules/sales-invoice/sales-invoice.service';
import { InventoryAdjustmentService } from '../src/modules/inventory-adjustment/inventory-adjustment.service';
import { businessToday } from '../src/common/utils/business-date.util';

/**
 * WRITES to the database in .env (run on a dev copy only):
 *   UNIT_DECIMALS_DB_TEST=1 npx jest --config ./test/jest-e2e.json unit-decimals
 * QA A3: with «يقبل الكسور» off on «منتج اختبار 1»'s unit, a fractional quantity is
 * refused on a sales invoice and a stock adjustment; a whole one passes
 * (that draft is deleted again). The unit's flag is restored afterwards.
 */
const enabled = process.env.UNIT_DECIMALS_DB_TEST === '1';

(enabled ? describe : describe.skip)(
  'unit «allow decimals» ↔ database (writes)',
  () => {
    let app: INestApplicationContext;
    let ds: DataSource;
    const today = businessToday();

    beforeAll(async () => {
      app = await NestFactory.createApplicationContext(AppModule, {
        logger: false,
      });
      ds = app.get(DataSource);
    }, 120000);

    afterAll(async () => {
      await app?.close();
    });

    it('refuses fractions for a whole-number unit, accepts whole numbers', async () => {
      const [product]: { id: string; unit_id: string }[] = await ds.query(
        "SELECT id, unit_id FROM products WHERE name_en = 'E2E test product 1' AND deleted_at IS NULL LIMIT 1",
      );
      const [wh]: { id: string; branch_id: string }[] = await ds.query(
        'SELECT id, branch_id FROM warehouses WHERE is_active = 1 AND deleted_at IS NULL AND branch_id IS NOT NULL LIMIT 1',
      );
      const [period]: { id: string; fiscal_year_id: string }[] = await ds.query(
        'SELECT id, fiscal_year_id FROM accounting_periods WHERE start_date <= ? AND end_date >= ? AND is_closed = 0 LIMIT 1',
        [today, today],
      );
      const [customer]: { id: string }[] = await ds.query(
        'SELECT id FROM customers WHERE deleted_at IS NULL AND is_active = 1 LIMIT 1',
      );
      const [admin]: { id: string }[] = await ds.query(
        "SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE r.code = 'ADMIN' AND u.deleted_at IS NULL LIMIT 1",
      );
      expect(
        product?.unit_id && wh && period && customer && admin,
      ).toBeTruthy();
      const [unit]: { allow_decimals: number | string }[] = await ds.query(
        'SELECT allow_decimals FROM units WHERE id = ?',
        [product.unit_id],
      );

      const invoice = (quantity: number) =>
        app.get(SalesInvoiceService).create(
          {
            customerId: customer.id,
            invoiceDate: today,
            branchId: wh.branch_id,
            warehouseId: wh.id,
            fiscalYearId: period.fiscal_year_id,
            accountingPeriodId: period.id,
            paymentType: 'credit',
            notes: 'e2e unit decimals',
            items: [
              {
                productId: product.id,
                warehouseId: wh.id,
                quantity,
                unitPrice: 100,
                vatRate: 0,
              },
            ],
          } as never,
          admin.id,
          null,
        );

      await ds.query('UPDATE units SET allow_decimals = 0 WHERE id = ?', [
        product.unit_id,
      ]);
      try {
        await expect(invoice(1.5)).rejects.toThrow(/يجب أن تكون عدداً صحيحاً/);
        await expect(
          app.get(InventoryAdjustmentService).create(
            {
              adjustmentDate: today,
              warehouseId: wh.id,
              fiscalYearId: period.fiscal_year_id,
              accountingPeriodId: period.id,
              reason: 'e2e',
              items: [
                {
                  productId: product.id,
                  adjustmentType: 'increase',
                  quantity: 2.5,
                  unitCost: 10,
                },
              ],
            } as never,
            admin.id,
          ),
        ).rejects.toThrow(/لا تقبل الكسور/);
        const whole = await invoice(2);
        expect(whole.id).toBeTruthy();
        await app.get(SalesInvoiceService).remove(whole.id, admin.id, null);
      } finally {
        await ds.query('UPDATE units SET allow_decimals = ? WHERE id = ?', [
          Number(unit.allow_decimals),
          product.unit_id,
        ]);
      }
    }, 60000);
  },
);
