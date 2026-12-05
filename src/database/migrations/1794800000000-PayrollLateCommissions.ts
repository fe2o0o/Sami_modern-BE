import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Late commissions on payroll: each invoice / return commission row records the
 * payroll run that paid it (`payroll_run_id`), so a commission posted after its
 * month's payroll was approved can be offered on a later run.
 *
 * Backfill: rows already counted by an approved run (same employee, document
 * dated in the run's month, posted before the run was approved) are marked with
 * that run. Rows posted after the approval stay unpaid and show as late.
 */
export class PayrollLateCommissions1794800000000 implements MigrationInterface {
  name = 'PayrollLateCommissions1794800000000';

  private async addColumn(q: QueryRunner, table: string, column: string, ddl: string): Promise<void> {
    const cols = (await q.query(`SHOW COLUMNS FROM \`${table}\` LIKE '${column}'`)) as unknown[];
    if (!cols.length) await q.query(`ALTER TABLE \`${table}\` ADD ${ddl}`);
  }

  private async addIndex(q: QueryRunner, table: string, name: string, column: string): Promise<void> {
    const idx = (await q.query(`SHOW INDEX FROM \`${table}\` WHERE Key_name = '${name}'`)) as unknown[];
    if (!idx.length) await q.query(`CREATE INDEX \`${name}\` ON \`${table}\` (\`${column}\`)`);
  }

  public async up(q: QueryRunner): Promise<void> {
    await this.addColumn(q, 'sales_invoice_commissions', 'payroll_run_id', '`payroll_run_id` varchar(36) NULL');
    await this.addColumn(q, 'sales_return_commissions', 'payroll_run_id', '`payroll_run_id` varchar(36) NULL');
    await this.addIndex(q, 'sales_invoice_commissions', 'IDX_sales_invoice_commissions_payroll_run', 'payroll_run_id');
    await this.addIndex(q, 'sales_return_commissions', 'IDX_sales_return_commissions_payroll_run', 'payroll_run_id');
    await this.addColumn(q, 'payroll_lines', 'late_commission_items', '`late_commission_items` json NULL');
    await this.addColumn(q, 'payroll_lines', 'late_commissions', '`late_commissions` decimal(18,2) NOT NULL DEFAULT 0');

    await q.query(`
      UPDATE sales_invoice_commissions c
        JOIN sales_invoices si ON si.id = c.sales_invoice_id AND si.deleted_at IS NULL AND si.status = 'posted'
        JOIN payroll_lines pl ON pl.employee_id = c.employee_id AND pl.deleted_at IS NULL
        JOIN payroll_runs r ON r.id = pl.run_id AND r.deleted_at IS NULL AND r.status IN ('approved', 'partially_paid', 'paid')
                           AND si.invoice_date BETWEEN r.period_month AND LAST_DAY(r.period_month)
         SET c.payroll_run_id = r.id
       WHERE c.payroll_run_id IS NULL AND c.deleted_at IS NULL
         AND (si.posted_at IS NULL OR r.approved_at IS NULL OR si.posted_at <= r.approved_at)`);
    await q.query(`
      UPDATE sales_return_commissions c
        JOIN sales_returns sr ON sr.id = c.sales_return_id AND sr.deleted_at IS NULL AND sr.status = 'posted'
        JOIN payroll_lines pl ON pl.employee_id = c.employee_id AND pl.deleted_at IS NULL
        JOIN payroll_runs r ON r.id = pl.run_id AND r.deleted_at IS NULL AND r.status IN ('approved', 'partially_paid', 'paid')
                           AND sr.return_date BETWEEN r.period_month AND LAST_DAY(r.period_month)
         SET c.payroll_run_id = r.id
       WHERE c.payroll_run_id IS NULL AND c.deleted_at IS NULL
         AND (sr.posted_at IS NULL OR r.approved_at IS NULL OR sr.posted_at <= r.approved_at)`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('ALTER TABLE `payroll_lines` DROP COLUMN `late_commissions`');
    await q.query('ALTER TABLE `payroll_lines` DROP COLUMN `late_commission_items`');
    await q.query('DROP INDEX `IDX_sales_return_commissions_payroll_run` ON `sales_return_commissions`');
    await q.query('DROP INDEX `IDX_sales_invoice_commissions_payroll_run` ON `sales_invoice_commissions`');
    await q.query('ALTER TABLE `sales_return_commissions` DROP COLUMN `payroll_run_id`');
    await q.query('ALTER TABLE `sales_invoice_commissions` DROP COLUMN `payroll_run_id`');
  }
}
