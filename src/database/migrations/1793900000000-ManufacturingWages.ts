import { MigrationInterface, QueryRunner } from 'typeorm';

const BASE = `\`id\` varchar(36) NOT NULL, \`created_at\` timestamp(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), \`updated_at\` timestamp(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6), \`deleted_at\` timestamp(6) NULL, \`version\` int NOT NULL DEFAULT '1'`;

/**
 * Workers' manufacturing wages (أجور التصنيع): the worker + wage on each internal
 * order stage (booked when the stage is finished: DR product cost / CR «أجور
 * تصنيع مستحقة» per employee), the order's labour cost, the settings account,
 * the payroll line/run amounts and the «صرف أجور تصنيع» documents. Additive only.
 */
export class ManufacturingWages1793900000000 implements MigrationInterface {
  name = 'ManufacturingWages1793900000000';

  public async up(q: QueryRunner): Promise<void> {
    if (!(await q.hasColumn('manufacturing_order_stages', 'employee_id'))) {
      await q.query('ALTER TABLE `manufacturing_order_stages` ADD `employee_id` varchar(36) NULL');
      await q.query('ALTER TABLE `manufacturing_order_stages` ADD `employee_name` varchar(150) NULL');
      await q.query('ALTER TABLE `manufacturing_order_stages` ADD `unit_wage` decimal(18,2) NULL');
      await q.query('ALTER TABLE `manufacturing_order_stages` ADD `wage_amount` decimal(18,2) NOT NULL DEFAULT 0');
      await q.query('ALTER TABLE `manufacturing_order_stages` ADD `wage_journal_entry_id` varchar(36) NULL');
      await q.query('CREATE INDEX `IDX_manufacturing_order_stages_employee` ON `manufacturing_order_stages` (`employee_id`)');
    }
    if (!(await q.hasColumn('manufacturing_orders', 'labor_cost'))) {
      await q.query('ALTER TABLE `manufacturing_orders` ADD `labor_cost` decimal(18,2) NOT NULL DEFAULT 0');
    }
    if (!(await q.hasColumn('accounting_settings', 'manufacturing_wages_payable_account_id'))) {
      await q.query('ALTER TABLE `accounting_settings` ADD `manufacturing_wages_payable_account_id` varchar(36) NULL');
    }
    if (!(await q.hasColumn('payroll_lines', 'manufacturing_wages'))) {
      await q.query('ALTER TABLE `payroll_lines` ADD `manufacturing_wages` decimal(18,2) NOT NULL DEFAULT 0');
    }
    if (!(await q.hasColumn('payroll_runs', 'total_manufacturing_wages'))) {
      await q.query('ALTER TABLE `payroll_runs` ADD `total_manufacturing_wages` decimal(18,2) NOT NULL DEFAULT 0');
    }
    if (!(await q.hasTable('manufacturing_wage_payments'))) {
      await q.query(
        `CREATE TABLE \`manufacturing_wage_payments\` (${BASE}, \`payment_number\` varchar(50) NULL, \`employee_id\` varchar(36) NOT NULL, \`employee_name\` varchar(150) NULL, \`branch_id\` varchar(36) NULL, \`payment_date\` date NOT NULL, \`amount\` decimal(18,2) NOT NULL DEFAULT 0, \`method\` varchar(20) NOT NULL, \`treasury_id\` varchar(36) NULL, \`bank_account_id\` varchar(36) NULL, \`paid_from_name\` varchar(200) NULL, \`notes\` text NULL, \`status\` varchar(20) NOT NULL DEFAULT 'posted', \`journal_entry_id\` varchar(36) NULL, \`reversal_journal_entry_id\` varchar(36) NULL, \`reversal_reason\` text NULL, \`reversed_at\` datetime NULL, \`created_by\` varchar(36) NULL, UNIQUE INDEX \`UQ_manufacturing_wage_payments_number\` (\`payment_number\`), INDEX \`IDX_manufacturing_wage_payments_employee\` (\`employee_id\`), INDEX \`IDX_manufacturing_wage_payments_branch\` (\`branch_id\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`,
      );
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('DROP TABLE IF EXISTS `manufacturing_wage_payments`');
    await q.query('ALTER TABLE `payroll_runs` DROP COLUMN `total_manufacturing_wages`');
    await q.query('ALTER TABLE `payroll_lines` DROP COLUMN `manufacturing_wages`');
    await q.query('ALTER TABLE `accounting_settings` DROP COLUMN `manufacturing_wages_payable_account_id`');
    await q.query('ALTER TABLE `manufacturing_orders` DROP COLUMN `labor_cost`');
    await q.query('DROP INDEX `IDX_manufacturing_order_stages_employee` ON `manufacturing_order_stages`');
    for (const c of ['wage_journal_entry_id', 'wage_amount', 'unit_wage', 'employee_name', 'employee_id']) {
      await q.query(`ALTER TABLE \`manufacturing_order_stages\` DROP COLUMN \`${c}\``);
    }
  }
}
