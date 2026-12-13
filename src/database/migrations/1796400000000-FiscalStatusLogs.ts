import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * QA M3: history of closing / reopening fiscal years and accounting periods,
 * with the reopen reason and who had closed it. Check-then-DDL (prod is MySQL).
 */
export class FiscalStatusLogs1796400000000 implements MigrationInterface {
  name = 'FiscalStatusLogs1796400000000';

  public async up(q: QueryRunner): Promise<void> {
    if (await q.hasTable('fiscal_status_logs')) return;
    await q.query(`
      CREATE TABLE \`fiscal_status_logs\` (
        \`id\` varchar(36) NOT NULL,
        \`created_at\` timestamp(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
        \`updated_at\` timestamp(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
        \`deleted_at\` timestamp(6) NULL,
        \`version\` int NOT NULL DEFAULT '1',
        \`target_type\` varchar(20) NOT NULL,
        \`target_id\` varchar(36) NOT NULL,
        \`fiscal_year_id\` varchar(36) NOT NULL,
        \`action\` varchar(20) NOT NULL,
        \`reason\` varchar(500) NULL,
        \`actor_id\` varchar(36) NULL,
        \`previous_closed_by\` varchar(36) NULL,
        \`previous_closed_at\` timestamp NULL,
        INDEX \`IDX_fiscal_status_target\` (\`target_id\`),
        INDEX \`IDX_fiscal_status_year\` (\`fiscal_year_id\`),
        PRIMARY KEY (\`id\`)
      ) ENGINE=InnoDB
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    if (await q.hasTable('fiscal_status_logs'))
      await q.query('DROP TABLE `fiscal_status_logs`');
  }
}
