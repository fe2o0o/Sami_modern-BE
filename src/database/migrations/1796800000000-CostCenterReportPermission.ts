import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `report_cost_centers.view` gates the cost-center reports (income by center,
 * production absorption, make-or-buy, unallocated). Roles that can read the
 * income statement get it — they already see the same figures in total.
 */
export class CostCenterReportPermission1796800000000 implements MigrationInterface {
  name = 'CostCenterReportPermission1796800000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `INSERT IGNORE INTO \`role_permissions\` (\`id\`, \`role_id\`, \`permission_key\`, \`created_at\`)
       SELECT UUID(), r.\`role_id\`, 'report_cost_centers.view', NOW()
         FROM (SELECT DISTINCT \`role_id\` FROM \`role_permissions\`
                WHERE \`permission_key\` = 'report_income_statement.view') r`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `DELETE FROM \`role_permissions\` WHERE \`permission_key\` = 'report_cost_centers.view'`,
    );
  }
}
