import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Optional accounts for stock-audit variances («عجز الجرد» / «زيادة الجرد»).
 * Empty → the audit adjustment posts to the inventory-adjustment account, as before.
 * Check-then-DDL: prod is MySQL (no ADD COLUMN IF NOT EXISTS).
 */
const COLUMNS = ['stock_audit_shortage_account_id', 'stock_audit_surplus_account_id'];

export class StockAuditAccounts1795900000000 implements MigrationInterface {
  name = 'StockAuditAccounts1795900000000';

  public async up(q: QueryRunner): Promise<void> {
    for (const col of COLUMNS) {
      if (!(await q.hasColumn('accounting_settings', col))) {
        await q.query(`ALTER TABLE \`accounting_settings\` ADD \`${col}\` varchar(36) NULL`);
      }
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    for (const col of COLUMNS) {
      if (await q.hasColumn('accounting_settings', col)) {
        await q.query(`ALTER TABLE \`accounting_settings\` DROP COLUMN \`${col}\``);
      }
    }
  }
}
