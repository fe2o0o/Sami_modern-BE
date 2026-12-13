import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Year-end closing (C1):
 *  - accounting_settings.retained_earnings_account_id — the equity account a fiscal
 *    year's net income is closed into;
 *  - fiscal_years.closing_journal_entry_id — the closing entry posted when the year
 *    was closed (reversed automatically if the year is reopened).
 * Check-then-DDL: prod is MySQL (no ADD COLUMN IF NOT EXISTS).
 */
const COLUMNS: [string, string][] = [
  ['accounting_settings', 'retained_earnings_account_id'],
  ['fiscal_years', 'closing_journal_entry_id'],
];

export class FiscalYearClosing1796300000000 implements MigrationInterface {
  name = 'FiscalYearClosing1796300000000';

  public async up(q: QueryRunner): Promise<void> {
    for (const [table, col] of COLUMNS) {
      if (!(await q.hasColumn(table, col))) {
        await q.query(`ALTER TABLE \`${table}\` ADD \`${col}\` varchar(36) NULL`);
      }
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    for (const [table, col] of COLUMNS) {
      if (await q.hasColumn(table, col)) {
        await q.query(`ALTER TABLE \`${table}\` DROP COLUMN \`${col}\``);
      }
    }
  }
}
