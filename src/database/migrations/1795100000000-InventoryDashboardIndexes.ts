import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Indexes behind the inventory dashboard's ledger queries: period flows filter
 * movements by date (company-wide) or by warehouse + date. The product + date
 * and source indexes come with Product 360 (1795000000000). Declared on the
 * entity too, so a schema sync keeps them.
 */
export class InventoryDashboardIndexes1795100000000 implements MigrationInterface {
  name = 'InventoryDashboardIndexes1795100000000';

  private async addIndex(q: QueryRunner, name: string, cols: string): Promise<void> {
    const idx = (await q.query(`SHOW INDEX FROM \`stock_movements\` WHERE Key_name = '${name}'`)) as unknown[];
    if (!idx.length) await q.query(`CREATE INDEX \`${name}\` ON \`stock_movements\` (${cols})`);
  }

  public async up(q: QueryRunner): Promise<void> {
    await this.addIndex(q, 'IDX_stock_movements_date', '`movement_date`');
    await this.addIndex(q, 'IDX_stock_movements_warehouse_date', '`warehouse_id`, `movement_date`');
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('DROP INDEX `IDX_stock_movements_warehouse_date` ON `stock_movements`');
    await q.query('DROP INDEX `IDX_stock_movements_date` ON `stock_movements`');
  }
}
