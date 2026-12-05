import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Composite indexes behind the sales dashboard's aggregates: every query
 * filters documents by status + date range (+ branch). Declared on the
 * entities too, so a schema sync keeps them.
 */
export class SalesDashboardIndexes1794600000000 implements MigrationInterface {
  name = 'SalesDashboardIndexes1794600000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query('CREATE INDEX IF NOT EXISTS `IDX_sales_invoices_status_date_branch` ON `sales_invoices` (`status`, `invoice_date`, `branch_id`)');
    await q.query('CREATE INDEX IF NOT EXISTS `IDX_sales_returns_status_date_branch` ON `sales_returns` (`status`, `return_date`, `branch_id`)');
    await q.query('CREATE INDEX IF NOT EXISTS `IDX_sales_deliveries_date_branch` ON `sales_deliveries` (`delivery_date`, `branch_id`)');
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('DROP INDEX IF EXISTS `IDX_sales_deliveries_date_branch` ON `sales_deliveries`');
    await q.query('DROP INDEX IF EXISTS `IDX_sales_returns_status_date_branch` ON `sales_returns`');
    await q.query('DROP INDEX IF EXISTS `IDX_sales_invoices_status_date_branch` ON `sales_invoices`');
  }
}
