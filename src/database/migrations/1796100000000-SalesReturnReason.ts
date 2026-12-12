import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * «سبب المرتجع» on sales returns: one of manufacturing_defect / wrong_size /
 * delay / changed_mind / other. Null on older returns (shown as "not specified").
 * Check-then-DDL: prod is MySQL (no IF NOT EXISTS on columns / indexes).
 */
const INDEX = 'IDX_sales_returns_reason';

export class SalesReturnReason1796100000000 implements MigrationInterface {
  name = 'SalesReturnReason1796100000000';

  public async up(q: QueryRunner): Promise<void> {
    if (!(await q.hasColumn('sales_returns', 'reason'))) {
      await q.query('ALTER TABLE `sales_returns` ADD `reason` varchar(30) NULL');
    }
    const idx: unknown[] = await q.query(`SHOW INDEX FROM \`sales_returns\` WHERE Key_name = '${INDEX}'`);
    if (!idx.length) await q.query(`CREATE INDEX \`${INDEX}\` ON \`sales_returns\` (\`reason\`)`);
  }

  public async down(q: QueryRunner): Promise<void> {
    const idx: unknown[] = await q.query(`SHOW INDEX FROM \`sales_returns\` WHERE Key_name = '${INDEX}'`);
    if (idx.length) await q.query(`DROP INDEX \`${INDEX}\` ON \`sales_returns\``);
    if (await q.hasColumn('sales_returns', 'reason')) {
      await q.query('ALTER TABLE `sales_returns` DROP COLUMN `reason`');
    }
  }
}
