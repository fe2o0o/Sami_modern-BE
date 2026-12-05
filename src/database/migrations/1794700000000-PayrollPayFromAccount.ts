import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Payroll can be paid straight from a chart-of-accounts account (besides a
 * treasury / bank): `payroll_payments.account_id` + 'account' in the HR cash
 * method enums (only payroll uses it; the others are widened to match the entity).
 */
export class PayrollPayFromAccount1794700000000 implements MigrationInterface {
  name = 'PayrollPayFromAccount1794700000000';

  public async up(q: QueryRunner): Promise<void> {
    const cols = (await q.query("SHOW COLUMNS FROM `payroll_payments` LIKE 'account_id'")) as unknown[];
    if (!cols.length) await q.query('ALTER TABLE `payroll_payments` ADD `account_id` varchar(36) NULL AFTER `bank_account_id`');
    await q.query("ALTER TABLE `payroll_payments` MODIFY `method` enum ('treasury','bank','account') NOT NULL");
    await q.query("ALTER TABLE `employee_advances` MODIFY `payment_method` enum ('treasury','bank','account') NULL");
    await q.query("ALTER TABLE `employee_custodies` MODIFY `payment_method` enum ('treasury','bank','account') NOT NULL");
    await q.query("ALTER TABLE `employee_custody_settlements` MODIFY `method` enum ('treasury','bank','account') NULL");
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query("ALTER TABLE `employee_custody_settlements` MODIFY `method` enum ('treasury','bank') NULL");
    await q.query("ALTER TABLE `employee_custodies` MODIFY `payment_method` enum ('treasury','bank') NOT NULL");
    await q.query("ALTER TABLE `employee_advances` MODIFY `payment_method` enum ('treasury','bank') NULL");
    await q.query("ALTER TABLE `payroll_payments` MODIFY `method` enum ('treasury','bank') NOT NULL");
    await q.query('ALTER TABLE `payroll_payments` DROP COLUMN `account_id`');
  }
}
