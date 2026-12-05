import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Indexes behind the purchase dashboard's aggregates: every document query
 * filters by status + date range (+ branch), and the price history reads a
 * product's lines. Declared on the entities too, so a schema sync keeps them.
 */
export class PurchaseDashboardIndexes1794900000000 implements MigrationInterface {
  name = 'PurchaseDashboardIndexes1794900000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query('CREATE INDEX IF NOT EXISTS `IDX_purchase_invoices_status_date_branch` ON `purchase_invoices` (`status`, `invoice_date`, `branch_id`)');
    await q.query('CREATE INDEX IF NOT EXISTS `IDX_purchase_returns_status_date_branch` ON `purchase_returns` (`status`, `return_date`, `branch_id`)');
    await q.query('CREATE INDEX IF NOT EXISTS `IDX_purchase_invoice_items_product` ON `purchase_invoice_items` (`product_id`)');
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('DROP INDEX IF EXISTS `IDX_purchase_invoice_items_product` ON `purchase_invoice_items`');
    await q.query('DROP INDEX IF EXISTS `IDX_purchase_returns_status_date_branch` ON `purchase_returns`');
    await q.query('DROP INDEX IF EXISTS `IDX_purchase_invoices_status_date_branch` ON `purchase_invoices`');
  }
}
