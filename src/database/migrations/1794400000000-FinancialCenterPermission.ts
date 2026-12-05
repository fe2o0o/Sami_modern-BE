import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `financial_center.view` gates the dashboard's Financial Intelligence Center
 * (profitability, balance sheet, receivables… — the old financial tab was open
 * to every user). Roles that can already read the income statement or the
 * profit & loss report get it, so nobody who saw these figures loses them.
 */
export class FinancialCenterPermission1794400000000 implements MigrationInterface {
  name = 'FinancialCenterPermission1794400000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `INSERT IGNORE INTO \`role_permissions\` (\`id\`, \`role_id\`, \`permission_key\`, \`created_at\`)
       SELECT UUID(), r.\`role_id\`, 'financial_center.view', NOW()
         FROM (SELECT DISTINCT \`role_id\` FROM \`role_permissions\`
                WHERE \`permission_key\` IN ('report_income_statement.view', 'report_profit_loss.view')) r`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DELETE FROM \`role_permissions\` WHERE \`permission_key\` = 'financial_center.view'`);
  }
}
