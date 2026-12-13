import { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { SalesInvoiceService } from '../src/modules/sales-invoice/sales-invoice.service';
import { SalesInvoicePostingService } from '../src/modules/sales-invoice/sales-invoice-posting.service';
import { PurchaseInvoiceService } from '../src/modules/purchase-invoice/purchase-invoice.service';
import { businessToday } from '../src/common/utils/business-date.util';

/**
 * WRITES to the database in .env (run on a dev copy only):
 *   OVERSELL_DB_TEST=1 npx jest --config ./test/jest-e2e.json oversell-discount
 * M2: a sales invoice whose stock lines (summed per warehouse + product) are above
 *     what's available is refused unless the oversell is confirmed; the stock check
 *     lists it; once confirmed it reserves as before. The invoice is reversed again.
 * M5: a discount above 100% / above the line value is refused on sales and
 *     purchase invoices (nothing is saved).
 */
const enabled = process.env.OVERSELL_DB_TEST === '1';

(enabled ? describe : describe.skip)(
  'oversell + discount guards ↔ database (writes)',
  () => {
    let app: INestApplicationContext;
    let ds: DataSource;
    const today = businessToday();
    let ctx: {
      productId: string;
      warehouseId: string;
      branchId: string;
      period: { id: string; fiscal_year_id: string };
      customerId: string;
      supplierId: string;
      adminId: string;
    };

    beforeAll(async () => {
      app = await NestFactory.createApplicationContext(AppModule, {
        logger: false,
      });
      ds = app.get(DataSource);
      const [product]: { id: string }[] = await ds.query(
        "SELECT id FROM products WHERE name_en = 'E2E test product 1' AND deleted_at IS NULL LIMIT 1",
      );
      const [wh]: { warehouse_id: string; branch_id: string }[] =
        await ds.query(
          `SELECT ws.warehouse_id, w.branch_id FROM warehouse_stock ws
         JOIN warehouses w ON w.id = ws.warehouse_id AND w.is_active = 1 AND w.deleted_at IS NULL
        WHERE ws.product_id = ? AND ws.quantity - ws.reserved_quantity >= 2 ORDER BY ws.quantity DESC LIMIT 1`,
          [product?.id],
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
      expect(
        product && wh && period && customer && supplier && admin,
      ).toBeTruthy();
      ctx = {
        productId: product.id,
        warehouseId: wh.warehouse_id,
        branchId: wh.branch_id,
        period,
        customerId: customer.id,
        supplierId: supplier.id,
        adminId: admin.id,
      };
    }, 120000);

    afterAll(async () => {
      await app?.close();
    });

    const free = async () => {
      const [r]: { quantity: string; reserved_quantity: string }[] =
        await ds.query(
          'SELECT quantity, reserved_quantity FROM warehouse_stock WHERE warehouse_id = ? AND product_id = ?',
          [ctx.warehouseId, ctx.productId],
        );
      return { qty: Number(r.quantity), reserved: Number(r.reserved_quantity) };
    };
    const salesDraft = (items: Record<string, unknown>[]) =>
      app.get(SalesInvoiceService).create(
        {
          customerId: ctx.customerId,
          invoiceDate: today,
          branchId: ctx.branchId,
          warehouseId: ctx.warehouseId,
          fiscalYearId: ctx.period.fiscal_year_id,
          accountingPeriodId: ctx.period.id,
          paymentType: 'credit',
          notes: 'e2e oversell',
          items: items.map((i) => ({
            productId: ctx.productId,
            warehouseId: ctx.warehouseId,
            unitPrice: 100,
            vatRate: 0,
            ...i,
          })),
        } as never,
        ctx.adminId,
        null,
      );

    it('M2: oversell is refused until confirmed, summed per product', async () => {
      const posting = app.get(SalesInvoicePostingService);
      const before = await free();
      const available = before.qty - before.reserved;
      // Two lines, each within what's available, together above it.
      const each = Math.floor(available / 2) + 1;
      const draft = await salesDraft([{ quantity: each }, { quantity: each }]);

      const short = await posting.stockCheck(draft.id, null);
      expect(short).toHaveLength(1);
      expect(short[0]).toMatchObject({
        productId: ctx.productId,
        requested: each * 2,
      });
      expect(short[0].available).toBeCloseTo(available, 3);

      await expect(posting.post(draft.id, ctx.adminId, null)).rejects.toThrow(
        /تتجاوز المتاح/,
      );
      const [still]: { status: string }[] = await ds.query(
        'SELECT status FROM sales_invoices WHERE id = ?',
        [draft.id],
      );
      expect(still.status).toBe('draft');
      expect((await free()).reserved).toBeCloseTo(before.reserved, 3);

      const posted = await posting.post(draft.id, ctx.adminId, null, {
        allowOversell: true,
      });
      expect(posted.status).toBe('posted');
      expect((await free()).reserved).toBeCloseTo(
        before.reserved + each * 2,
        3,
      );
      expect(await posting.stockCheck(draft.id, null)).toEqual([]); // not a draft any more

      await posting.reverse(
        draft.id,
        {
          reason: 'e2e',
          reversalDate: today,
          accountingPeriodId: ctx.period.id,
        },
        ctx.adminId,
        null,
      );
      expect((await free()).reserved).toBeCloseTo(before.reserved, 3);
    }, 60000);

    it('M2: within what is available posts without confirmation', async () => {
      const posting = app.get(SalesInvoicePostingService);
      const draft = await salesDraft([{ quantity: 1 }]);
      expect(await posting.stockCheck(draft.id, null)).toEqual([]);
      await posting.post(draft.id, ctx.adminId, null);
      await posting.reverse(
        draft.id,
        {
          reason: 'e2e',
          reversalDate: today,
          accountingPeriodId: ctx.period.id,
        },
        ctx.adminId,
        null,
      );
    }, 60000);

    it('M5: discounts above 100% / above the line value are refused', async () => {
      await expect(
        salesDraft([
          { quantity: 1, discountType: 'percentage', discountValue: 150 },
        ]),
      ).rejects.toThrow(/نسبة الخصم \(150%\) أكبر من 100%/);
      await expect(
        salesDraft([
          { quantity: 2, discountType: 'fixed', discountValue: 250 },
        ]),
      ).rejects.toThrow(/الخصم \(250\) أكبر من قيمة السطر \(200\)/);
      await expect(
        app.get(PurchaseInvoiceService).create(
          {
            supplierId: ctx.supplierId,
            invoiceDate: today,
            branchId: ctx.branchId,
            warehouseId: ctx.warehouseId,
            fiscalYearId: ctx.period.fiscal_year_id,
            accountingPeriodId: ctx.period.id,
            items: [
              {
                productId: ctx.productId,
                quantity: 1,
                unitPrice: 50,
                vatRate: 0,
                discountType: 'percentage',
                discountValue: 120,
              },
            ],
          } as never,
          ctx.adminId,
          null,
        ),
      ).rejects.toThrow(/أكبر من 100%/);
      const [n]: { c: string }[] = await ds.query(
        "SELECT COUNT(*) c FROM sales_invoices WHERE notes = 'e2e oversell' AND status = 'draft' AND deleted_at IS NULL",
      );
      expect(Number(n.c)).toBe(0);
    }, 60000);
  },
);
