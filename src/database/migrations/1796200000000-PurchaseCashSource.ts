import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The exact treasury / bank a CASH purchase invoice pays from (and its purchase
 * return is refunded into). Several treasuries can share one GL cash account, so
 * `cash_account_id` alone cannot say which cashbook moves. Null (older documents)
 * → resolved from the GL account + the document's branch.
 * Check-then-DDL: prod is MySQL (no ADD COLUMN IF NOT EXISTS).
 */
const TABLES = ['purchase_invoices', 'purchase_returns'];
const COLUMNS = ['treasury_id', 'bank_account_id'];

export class PurchaseCashSource1796200000000 implements MigrationInterface {
  name = 'PurchaseCashSource1796200000000';

  public async up(q: QueryRunner): Promise<void> {
    for (const table of TABLES) {
      for (const col of COLUMNS) {
        if (!(await q.hasColumn(table, col))) {
          await q.query(`ALTER TABLE \`${table}\` ADD \`${col}\` varchar(36) NULL`);
        }
      }
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    for (const table of TABLES) {
      for (const col of COLUMNS) {
        if (await q.hasColumn(table, col)) {
          await q.query(`ALTER TABLE \`${table}\` DROP COLUMN \`${col}\``);
        }
      }
    }
  }
}
