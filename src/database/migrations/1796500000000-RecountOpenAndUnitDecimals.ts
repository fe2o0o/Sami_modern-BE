import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * QA A2 + A3:
 *  - stock_audit_lines.recount_open — lines sent back for recount stay the only
 *    countable ones until the sheet is submitted again;
 *  - units.allow_decimals — «يقبل الكسور» (default on: nothing changes until a
 *    unit is switched off).
 * Check-then-DDL: prod is MySQL (no ADD COLUMN IF NOT EXISTS).
 */
const COLUMNS: [string, string, string][] = [
  ['stock_audit_lines', 'recount_open', 'tinyint NOT NULL DEFAULT 0'],
  ['units', 'allow_decimals', 'tinyint NOT NULL DEFAULT 1'],
];

export class RecountOpenAndUnitDecimals1796500000000 implements MigrationInterface {
  name = 'RecountOpenAndUnitDecimals1796500000000';

  public async up(q: QueryRunner): Promise<void> {
    for (const [table, col, def] of COLUMNS) {
      if (!(await q.hasColumn(table, col))) {
        await q.query(`ALTER TABLE \`${table}\` ADD \`${col}\` ${def}`);
      }
    }
    // Sheets already sent back for specific lines keep that scope.
    await q.query(
      "UPDATE `stock_audit_lines` l JOIN `stock_audit_sheets` s ON s.id = l.sheet_id SET l.recount_open = 1 WHERE l.line_status = 'recount' AND s.status = 'counting'",
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    for (const [table, col] of COLUMNS) {
      if (await q.hasColumn(table, col)) {
        await q.query(`ALTER TABLE \`${table}\` DROP COLUMN \`${col}\``);
      }
    }
  }
}
