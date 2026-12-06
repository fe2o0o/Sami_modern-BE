import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * HR dashboard:
 *  - `hr_dashboard.view` opens the dashboard's HR tab. Roles that can already
 *    read HR (`hr.view`) get it, so nobody who manages HR has to be granted it
 *    by hand (each section still needs its own permission).
 *  - indexes behind its date filters: status changes by effective date and
 *    employee documents by expiry date (declared on the entities too).
 * MySQL-safe: each index is checked before it is created.
 */
export class HrDashboard1795300000000 implements MigrationInterface {
  name = 'HrDashboard1795300000000';

  private async addIndex(
    q: QueryRunner,
    table: string,
    name: string,
    cols: string,
  ): Promise<void> {
    const idx = (await q.query(
      `SHOW INDEX FROM \`${table}\` WHERE Key_name = '${name}'`,
    )) as unknown[];
    if (!idx.length)
      await q.query(`CREATE INDEX \`${name}\` ON \`${table}\` (${cols})`);
  }

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `INSERT IGNORE INTO \`role_permissions\` (\`id\`, \`role_id\`, \`permission_key\`, \`created_at\`)
       SELECT UUID(), r.\`role_id\`, 'hr_dashboard.view', NOW()
         FROM (SELECT DISTINCT \`role_id\` FROM \`role_permissions\` WHERE \`permission_key\` = 'hr.view') r`,
    );
    await this.addIndex(
      q,
      'employee_status_changes',
      'IDX_employee_status_changes_effective_date',
      '`effective_date`',
    );
    await this.addIndex(
      q,
      'employee_documents',
      'IDX_employee_documents_expiry_date',
      '`expiry_date`',
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      'DROP INDEX `IDX_employee_documents_expiry_date` ON `employee_documents`',
    );
    await q.query(
      'DROP INDEX `IDX_employee_status_changes_effective_date` ON `employee_status_changes`',
    );
    await q.query(
      `DELETE FROM \`role_permissions\` WHERE \`permission_key\` = 'hr_dashboard.view'`,
    );
  }
}
