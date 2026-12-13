import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Cost centers (phase 1):
 *  - `cost_centers` tree (code, name, type, parent, header/active);
 *  - `journal_entry_lines.cost_center_id` (+ index) — a tag on the line only;
 *  - `chart_of_accounts.default_cost_center_id` — the center a revenue / expense
 *    account's lines get when none is chosen;
 *  - `vouchers.cost_center_id` — an «account» voucher on a revenue / expense account;
 *  - permissions `cost_centers.*` granted to roles that hold the same action on
 *    the chart of accounts.
 * Check-then-DDL throughout (prod is MySQL: no IF NOT EXISTS on columns / indexes).
 */
export class CostCenters1796600000000 implements MigrationInterface {
  name = 'CostCenters1796600000000';

  private async addColumn(
    q: QueryRunner,
    table: string,
    column: string,
    ddl: string,
  ): Promise<void> {
    if (!(await q.hasColumn(table, column)))
      await q.query(`ALTER TABLE \`${table}\` ADD \`${column}\` ${ddl}`);
  }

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

  private async dropIndex(
    q: QueryRunner,
    table: string,
    name: string,
  ): Promise<void> {
    const idx = (await q.query(
      `SHOW INDEX FROM \`${table}\` WHERE Key_name = '${name}'`,
    )) as unknown[];
    if (idx.length) await q.query(`DROP INDEX \`${name}\` ON \`${table}\``);
  }

  public async up(q: QueryRunner): Promise<void> {
    if (!(await q.hasTable('cost_centers'))) {
      await q.query(`
        CREATE TABLE \`cost_centers\` (
          \`id\` varchar(36) NOT NULL,
          \`created_at\` timestamp(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          \`updated_at\` timestamp(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
          \`deleted_at\` timestamp(6) NULL,
          \`version\` int NOT NULL DEFAULT '1',
          \`code\` varchar(50) NOT NULL,
          \`name\` varchar(255) NOT NULL,
          \`name_en\` varchar(255) NULL,
          \`type\` varchar(20) NOT NULL DEFAULT 'admin',
          \`level\` int NOT NULL DEFAULT '1',
          \`is_header\` tinyint NOT NULL DEFAULT 0,
          \`is_active\` tinyint NOT NULL DEFAULT 1,
          \`notes\` text NULL,
          \`parent_id\` varchar(36) NULL,
          \`created_by\` varchar(36) NULL,
          \`updated_by\` varchar(36) NULL,
          \`deleted_by\` varchar(36) NULL,
          UNIQUE INDEX \`IDX_cost_centers_code\` (\`code\`),
          INDEX \`IDX_cost_centers_parent\` (\`parent_id\`),
          PRIMARY KEY (\`id\`),
          CONSTRAINT \`FK_cost_centers_parent\` FOREIGN KEY (\`parent_id\`) REFERENCES \`cost_centers\`(\`id\`) ON DELETE RESTRICT ON UPDATE NO ACTION
        ) ENGINE=InnoDB
      `);
    }
    await this.addColumn(
      q,
      'journal_entry_lines',
      'cost_center_id',
      'varchar(36) NULL',
    );
    await this.addIndex(
      q,
      'journal_entry_lines',
      'IDX_journal_entry_lines_cost_center',
      '`cost_center_id`',
    );
    await this.addColumn(
      q,
      'chart_of_accounts',
      'default_cost_center_id',
      'varchar(36) NULL',
    );
    await this.addColumn(q, 'vouchers', 'cost_center_id', 'varchar(36) NULL');

    for (const action of ['view', 'create', 'edit', 'delete']) {
      await q.query(
        `INSERT IGNORE INTO \`role_permissions\` (\`id\`, \`role_id\`, \`permission_key\`, \`created_at\`)
         SELECT UUID(), r.\`role_id\`, 'cost_centers.${action}', NOW()
           FROM (SELECT DISTINCT \`role_id\` FROM \`role_permissions\` WHERE \`permission_key\` = 'chart_of_accounts.${action}') r`,
      );
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      "DELETE FROM `role_permissions` WHERE `permission_key` LIKE 'cost_centers.%'",
    );
    if (await q.hasColumn('vouchers', 'cost_center_id'))
      await q.query('ALTER TABLE `vouchers` DROP COLUMN `cost_center_id`');
    if (await q.hasColumn('chart_of_accounts', 'default_cost_center_id')) {
      await q.query(
        'ALTER TABLE `chart_of_accounts` DROP COLUMN `default_cost_center_id`',
      );
    }
    await this.dropIndex(
      q,
      'journal_entry_lines',
      'IDX_journal_entry_lines_cost_center',
    );
    if (await q.hasColumn('journal_entry_lines', 'cost_center_id')) {
      await q.query(
        'ALTER TABLE `journal_entry_lines` DROP COLUMN `cost_center_id`',
      );
    }
    if (await q.hasTable('cost_centers'))
      await q.query('DROP TABLE `cost_centers`');
  }
}
