import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Cost centers (phase 4 — allocation of shared expenses):
 *  - `cost_allocation_rules`: a source center (e.g. «خدمات مساندة»), optionally
 *    one expense account (none = every expense account not covered by another
 *    rule of the same source);
 *  - `cost_allocation_rule_targets`: the receiving centers and their fixed %;
 *  - `cost_allocation_runs`: one posted allocation entry per accounting period
 *    (journal source type `cost_allocation`), reversible;
 *  - permissions `cost_allocation.*`: view / create / edit / delete from the same
 *    action on cost centers, post / reverse from the same action on journal entries.
 * Check-then-DDL (prod is MySQL).
 */
export class CostAllocations1796900000000 implements MigrationInterface {
  name = 'CostAllocations1796900000000';

  private readonly base = `
    \`id\` varchar(36) NOT NULL,
    \`created_at\` timestamp(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    \`updated_at\` timestamp(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
    \`deleted_at\` timestamp(6) NULL,
    \`version\` int NOT NULL DEFAULT '1',`;

  public async up(q: QueryRunner): Promise<void> {
    if (!(await q.hasTable('cost_allocation_rules'))) {
      await q.query(`
        CREATE TABLE \`cost_allocation_rules\` (${this.base}
          \`name\` varchar(255) NOT NULL,
          \`source_cost_center_id\` varchar(36) NOT NULL,
          \`account_id\` varchar(36) NULL,
          \`is_active\` tinyint NOT NULL DEFAULT 1,
          \`notes\` text NULL,
          \`created_by\` varchar(36) NULL,
          \`updated_by\` varchar(36) NULL,
          \`deleted_by\` varchar(36) NULL,
          INDEX \`IDX_cost_allocation_rules_source\` (\`source_cost_center_id\`),
          PRIMARY KEY (\`id\`)
        ) ENGINE=InnoDB`);
    }
    if (!(await q.hasTable('cost_allocation_rule_targets'))) {
      await q.query(`
        CREATE TABLE \`cost_allocation_rule_targets\` (${this.base}
          \`rule_id\` varchar(36) NOT NULL,
          \`cost_center_id\` varchar(36) NOT NULL,
          \`percent\` decimal(9,4) NOT NULL,
          INDEX \`IDX_cost_allocation_rule_targets_rule\` (\`rule_id\`),
          PRIMARY KEY (\`id\`),
          CONSTRAINT \`FK_cost_allocation_rule_targets_rule\` FOREIGN KEY (\`rule_id\`) REFERENCES \`cost_allocation_rules\`(\`id\`) ON DELETE CASCADE ON UPDATE NO ACTION
        ) ENGINE=InnoDB`);
    }
    if (!(await q.hasTable('cost_allocation_runs'))) {
      await q.query(`
        CREATE TABLE \`cost_allocation_runs\` (${this.base}
          \`accounting_period_id\` varchar(36) NOT NULL,
          \`fiscal_year_id\` varchar(36) NOT NULL,
          \`entry_date\` date NOT NULL,
          \`status\` varchar(20) NOT NULL DEFAULT 'posted',
          \`total_amount\` decimal(18,2) NOT NULL DEFAULT '0.00',
          \`rule_count\` int NOT NULL DEFAULT '0',
          \`journal_entry_id\` varchar(36) NULL,
          \`reversal_journal_entry_id\` varchar(36) NULL,
          \`notes\` text NULL,
          \`created_by\` varchar(36) NULL,
          \`reversed_by\` varchar(36) NULL,
          \`reversed_at\` datetime NULL,
          \`reversal_reason\` varchar(500) NULL,
          INDEX \`IDX_cost_allocation_runs_period\` (\`accounting_period_id\`),
          PRIMARY KEY (\`id\`)
        ) ENGINE=InnoDB`);
    }

    const grants: [string, string][] = [
      ['view', 'cost_centers.view'],
      ['create', 'cost_centers.create'],
      ['edit', 'cost_centers.edit'],
      ['delete', 'cost_centers.delete'],
      ['post', 'journal_entries.post'],
      ['reverse', 'journal_entries.reverse'],
    ];
    for (const [action, from] of grants) {
      await q.query(
        `INSERT IGNORE INTO \`role_permissions\` (\`id\`, \`role_id\`, \`permission_key\`, \`created_at\`)
         SELECT UUID(), r.\`role_id\`, 'cost_allocation.${action}', NOW()
           FROM (SELECT DISTINCT \`role_id\` FROM \`role_permissions\` WHERE \`permission_key\` = '${from}') r`,
      );
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      "DELETE FROM `role_permissions` WHERE `permission_key` LIKE 'cost_allocation.%'",
    );
    for (const t of [
      'cost_allocation_runs',
      'cost_allocation_rule_targets',
      'cost_allocation_rules',
    ]) {
      if (await q.hasTable(t)) await q.query(`DROP TABLE \`${t}\``);
    }
  }
}
