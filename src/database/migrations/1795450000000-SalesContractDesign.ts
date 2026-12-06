import { MigrationInterface, QueryRunner } from 'typeorm';

const BASE = `\`id\` varchar(36) NOT NULL, \`created_at\` timestamp(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), \`updated_at\` timestamp(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6), \`deleted_at\` timestamp(6) NULL, \`version\` int NOT NULL DEFAULT '1'`;

/**
 * Contracts — all invoice products + per-item design. Additive only:
 *  - sales_contract_items: line_type (stock | manufacturing), design_mode
 *    (standard | custom), product_images (snapshot), selected_image_ids;
 *  - sales_contract_sketches: the custom-design sketch (canvas JSON + PNG
 *    preview file kept in private storage/contracts/<contractId>/).
 * Check-then-DDL (MySQL has no ADD COLUMN IF NOT EXISTS) so a re-run is safe.
 */
export class SalesContractDesign1795450000000 implements MigrationInterface {
  name = 'SalesContractDesign1795450000000';

  public async up(q: QueryRunner): Promise<void> {
    const columns: [string, string][] = [
      ['line_type', "`line_type` varchar(20) NOT NULL DEFAULT 'manufacturing'"],
      ['design_mode', "`design_mode` varchar(20) NOT NULL DEFAULT 'standard'"],
      ['product_images', '`product_images` json NULL'],
      ['selected_image_ids', '`selected_image_ids` json NULL'],
    ];
    for (const [col, ddl] of columns) {
      if (!(await q.hasColumn('sales_contract_items', col))) await q.query(`ALTER TABLE \`sales_contract_items\` ADD ${ddl}`);
    }
    if (!(await q.hasTable('sales_contract_sketches'))) {
      await q.query(
        `CREATE TABLE \`sales_contract_sketches\` (${BASE}, \`contract_item_id\` varchar(36) NOT NULL, \`contract_id\` varchar(36) NOT NULL, \`revision\` int NOT NULL DEFAULT 1, \`canvas_json\` longtext NOT NULL, \`width\` int NOT NULL DEFAULT 0, \`height\` int NOT NULL DEFAULT 0, \`preview_file\` varchar(255) NULL, \`created_by\` varchar(36) NULL, \`updated_by\` varchar(36) NULL, UNIQUE INDEX \`IDX_sales_contract_sketches_item\` (\`contract_item_id\`), INDEX \`IDX_sales_contract_sketches_contract\` (\`contract_id\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`,
      );
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('DROP TABLE IF EXISTS `sales_contract_sketches`');
    for (const col of ['selected_image_ids', 'product_images', 'design_mode', 'line_type']) {
      if (await q.hasColumn('sales_contract_items', col)) await q.query(`ALTER TABLE \`sales_contract_items\` DROP COLUMN \`${col}\``);
    }
  }
}
