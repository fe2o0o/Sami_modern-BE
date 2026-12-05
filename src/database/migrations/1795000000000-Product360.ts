import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Product 360°:
 *  - `product_360.view` for roles that can already see products AND the
 *    product income report (the page shows both stock and profit);
 *  - stock ledger indexes: every query of the page filters one product over a
 *    date range, and joins a movement to its source document.
 */
export class Product3601795000000000 implements MigrationInterface {
  name = 'Product3601795000000000';

  private async addIndex(q: QueryRunner, name: string, cols: string): Promise<void> {
    const idx = (await q.query(`SHOW INDEX FROM \`stock_movements\` WHERE Key_name = '${name}'`)) as unknown[];
    if (!idx.length) await q.query(`CREATE INDEX \`${name}\` ON \`stock_movements\` (${cols})`);
  }

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `INSERT IGNORE INTO \`role_permissions\` (\`id\`, \`role_id\`, \`permission_key\`, \`created_at\`)
       SELECT UUID(), a.\`role_id\`, 'product_360.view', NOW()
         FROM (SELECT DISTINCT \`role_id\` FROM \`role_permissions\` WHERE \`permission_key\` = 'products.view') a
         JOIN (SELECT DISTINCT \`role_id\` FROM \`role_permissions\` WHERE \`permission_key\` = 'report_product_income.view') b
           ON b.\`role_id\` = a.\`role_id\``,
    );
    await this.addIndex(q, 'IDX_stock_movements_product_date', '`product_id`, `movement_date`');
    await this.addIndex(q, 'IDX_stock_movements_source', '`source_type`, `source_id`');
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('DROP INDEX `IDX_stock_movements_source` ON `stock_movements`');
    await q.query('DROP INDEX `IDX_stock_movements_product_date` ON `stock_movements`');
    await q.query(`DELETE FROM \`role_permissions\` WHERE \`permission_key\` = 'product_360.view'`);
  }
}
