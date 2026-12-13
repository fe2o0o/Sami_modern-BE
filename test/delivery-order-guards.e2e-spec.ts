import { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { SalesInvoiceService } from '../src/modules/sales-invoice/sales-invoice.service';
import { SalesInvoicePostingService } from '../src/modules/sales-invoice/sales-invoice-posting.service';
import { SalesDeliveryService } from '../src/modules/sales-delivery/sales-delivery.service';
import { businessToday } from '../src/common/utils/business-date.util';

/**
 * WRITES to the database in .env (run on a dev copy only):
 *   DELIVERY_GUARDS_DB_TEST=1 npx jest --config ./test/jest-e2e.json delivery-order-guards
 * M1: an invoice-linked delivery ORDER mirrors its invoice (ordered quantities,
 * line types, production-order links) and can't be rebuilt through the API:
 *  - PUT with items is refused and the lines stay as they were; header-only PUT works;
 *  - POST source=invoice is refused while the invoice has an order;
 *  - once the order is deleted, POST rebuilds it from the invoice (not from the request).
 * The invoice (credit, 1 unit of «منتج اختبار 1») is reversed again.
 */
const enabled = process.env.DELIVERY_GUARDS_DB_TEST === '1';

interface OrderLine {
  sales_invoice_item_id: string;
  line_type: string;
  ordered_quantity: string;
  quantity: string;
}

(enabled ? describe : describe.skip)(
  'delivery order guards ↔ database (writes)',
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

    const orderLines = (deliveryId: string): Promise<OrderLine[]> =>
      ds.query(
        'SELECT sales_invoice_item_id, line_type, ordered_quantity, quantity FROM sales_delivery_items WHERE sales_delivery_id = ? ORDER BY line_number',
        [deliveryId],
      );

    it('keeps the invoice order intact against PUT/POST rebuilds', async () => {
      const [product]: { id: string }[] = await ds.query(
        "SELECT id FROM products WHERE name_en = 'E2E test product 1' AND deleted_at IS NULL LIMIT 1",
      );
      const [wh]: { warehouse_id: string; branch_id: string }[] =
        await ds.query(
          `SELECT ws.warehouse_id, w.branch_id FROM warehouse_stock ws
         JOIN warehouses w ON w.id = ws.warehouse_id AND w.is_active = 1 AND w.deleted_at IS NULL
        WHERE ws.product_id = ? AND ws.quantity - ws.reserved_quantity >= 1 LIMIT 1`,
          [product?.id],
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
      expect(product && wh && period && customer && admin).toBeTruthy();

      const invoices = app.get(SalesInvoiceService);
      const invoicePosting = app.get(SalesInvoicePostingService);
      const deliveries = app.get(SalesDeliveryService);

      const draft = await invoices.create(
        {
          customerId: customer.id,
          invoiceDate: today,
          branchId: wh.branch_id,
          warehouseId: wh.warehouse_id,
          fiscalYearId: period.fiscal_year_id,
          accountingPeriodId: period.id,
          paymentType: 'credit',
          notes: 'e2e delivery guards',
          items: [
            {
              productId: product.id,
              warehouseId: wh.warehouse_id,
              quantity: 1,
              unitPrice: 750,
              vatRate: 0,
            },
          ],
        } as never,
        admin.id,
        null,
      );
      const invoice = await invoicePosting.post(draft.id, admin.id, null);
      try {
        const [order]: { id: string }[] = await ds.query(
          'SELECT id FROM sales_deliveries WHERE sales_invoice_id = ? AND deleted_at IS NULL',
          [invoice.id],
        );
        expect(order).toBeDefined();
        const before = await orderLines(order.id);
        expect(before).toHaveLength(1);
        expect(Number(before[0].ordered_quantity)).toBe(1);
        const itemId = before[0].sales_invoice_item_id;
        const header = {
          deliveryDate: today,
          fiscalYearId: period.fiscal_year_id,
          accountingPeriodId: period.id,
        };

        // PUT with lines → refused, nothing changes.
        await expect(
          deliveries.update(
            order.id,
            {
              ...header,
              items: [{ salesInvoiceItemId: itemId, quantity: 1 }],
            },
            admin.id,
          ),
        ).rejects.toThrow(/لا تُعدَّل/);
        expect(await orderLines(order.id)).toEqual(before);

        // Header-only PUT still works.
        await deliveries.update(
          order.id,
          { ...header, notes: 'e2e note' },
          admin.id,
        );
        expect(await orderLines(order.id)).toEqual(before);

        // POST a second order for the same invoice → refused.
        const create = () =>
          deliveries.create(
            {
              ...header,
              source: 'invoice',
              salesInvoiceId: invoice.id,
              notes: 'e2e rebuilt',
              items: [{ salesInvoiceItemId: itemId, quantity: 1 }],
            } as never,
            admin.id,
          );
        await expect(create()).rejects.toThrow(/أمر تسليم بالفعل/);

        // Deleted order → POST rebuilds it from the invoice.
        await deliveries.remove(order.id, admin.id);
        const rebuilt = await create();
        expect(rebuilt.id).not.toBe(order.id);
        expect(rebuilt.notes).toBe('e2e rebuilt');
        const after = await orderLines(rebuilt.id);
        expect(after).toHaveLength(1);
        expect(after[0]).toMatchObject({
          sales_invoice_item_id: itemId,
          line_type: before[0].line_type,
        });
        expect(Number(after[0].ordered_quantity)).toBe(1);
        expect(Number(after[0].quantity)).toBe(0);
      } finally {
        await invoicePosting.reverse(
          invoice.id,
          {
            reason: 'e2e',
            reversalDate: today,
            accountingPeriodId: period.id,
          },
          admin.id,
          null,
        );
      }
    }, 60000);
  },
);
