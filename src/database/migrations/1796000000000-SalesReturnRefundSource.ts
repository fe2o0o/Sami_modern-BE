import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The exact treasury / bank a CASH sales return refunds from. Several treasuries
 * can share one GL cash account, so `cash_account_id` alone cannot say which
 * cashbook the refund leaves. Null (older returns) → the first one on the account.
 * Check-then-DDL: prod is MySQL (no ADD COLUMN IF NOT EXISTS).
 */
const COLUMNS = ['treasury_id', 'bank_account_id'];

export class SalesReturnRefundSource1796000000000 implements MigrationInterface {
  name = 'SalesReturnRefundSource1796000000000';

  public async up(q: QueryRunner): Promise<void> {
    for (const col of COLUMNS) {
      if (!(await q.hasColumn('sales_returns', col))) {
        await q.query(`ALTER TABLE \`sales_returns\` ADD \`${col}\` varchar(36) NULL`);
      }
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    for (const col of COLUMNS) {
      if (await q.hasColumn('sales_returns', col)) {
        await q.query(`ALTER TABLE \`sales_returns\` DROP COLUMN \`${col}\``);
      }
    }
  }
}
