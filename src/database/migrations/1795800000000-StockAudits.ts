import { MigrationInterface, QueryRunner } from 'typeorm';

const BASE = `\`id\` varchar(36) NOT NULL, \`created_at\` timestamp(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), \`updated_at\` timestamp(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6), \`deleted_at\` timestamp(6) NULL, \`version\` int NOT NULL DEFAULT '1'`;

const TOTALS = `\`shortage_qty\` decimal(18,3) NOT NULL DEFAULT 0, \`shortage_value\` decimal(18,2) NOT NULL DEFAULT 0, \`surplus_qty\` decimal(18,3) NOT NULL DEFAULT 0, \`surplus_value\` decimal(18,2) NOT NULL DEFAULT 0, \`net_value\` decimal(18,2) NOT NULL DEFAULT 0`;

/** Who gets which `stock_audits.*` action, from a permission the role already holds. */
const GRANTS: [string[], string][] = [
  [['view', 'manage', 'count', 'approve', 'reverse', 'export'], 'inventory_adjustments.post'],
  [['view', 'count', 'export'], 'stock.view'],
];

/**
 * «جرد المخزون» (stock audit) — phase 1. Additive only:
 *  - audit → branch part → warehouse sheet, plus assignees (employees), lines and
 *    the entry trail;
 *  - `inventory_adjustments.source_type / source_id / source_number`, so the
 *    adjustment an approved sheet posts links back to its sheet;
 *  - `stock_audits.*` granted to roles that can post adjustments (all) and to
 *    roles that can see stock (view / count / export). Admin needs no grant.
 */
export class StockAudits1795800000000 implements MigrationInterface {
  name = 'StockAudits1795800000000';

  public async up(q: QueryRunner): Promise<void> {
    if (!(await q.hasTable('stock_audits'))) {
      await q.query(
        `CREATE TABLE \`stock_audits\` (${BASE}, \`audit_number\` varchar(50) NOT NULL, \`title\` varchar(200) NOT NULL, \`planned_date\` date NULL, \`status\` varchar(20) NOT NULL DEFAULT 'draft', \`blind\` tinyint NOT NULL DEFAULT 1, \`category_ids\` json NULL, \`notes\` text NULL, \`sheets_count\` int NOT NULL DEFAULT 0, \`approved_sheets\` int NOT NULL DEFAULT 0, ${TOTALS}, \`completed_at\` datetime NULL, \`cancelled_at\` datetime NULL, \`cancelled_by\` varchar(36) NULL, \`cancel_reason\` text NULL, \`created_by\` varchar(36) NULL, \`updated_by\` varchar(36) NULL, \`deleted_by\` varchar(36) NULL, UNIQUE INDEX \`IDX_stock_audits_number\` (\`audit_number\`), INDEX \`IDX_stock_audits_status\` (\`status\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`,
      );
    }
    if (!(await q.hasTable('stock_audit_branches'))) {
      await q.query(
        `CREATE TABLE \`stock_audit_branches\` (${BASE}, \`stock_audit_id\` varchar(36) NOT NULL, \`branch_id\` varchar(36) NULL, \`branch_name\` varchar(255) NULL, \`supervisor_employee_id\` varchar(36) NULL, \`status\` varchar(20) NOT NULL DEFAULT 'pending', \`sheets_count\` int NOT NULL DEFAULT 0, \`approved_sheets\` int NOT NULL DEFAULT 0, ${TOTALS}, INDEX \`IDX_stock_audit_branches_audit\` (\`stock_audit_id\`), INDEX \`IDX_stock_audit_branches_branch\` (\`branch_id\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`,
      );
      await q.query(
        'ALTER TABLE `stock_audit_branches` ADD CONSTRAINT `FK_stock_audit_branches_audit` FOREIGN KEY (`stock_audit_id`) REFERENCES `stock_audits`(`id`) ON DELETE CASCADE ON UPDATE NO ACTION',
      );
    }
    if (!(await q.hasTable('stock_audit_sheets'))) {
      await q.query(
        `CREATE TABLE \`stock_audit_sheets\` (${BASE}, \`stock_audit_id\` varchar(36) NOT NULL, \`audit_branch_id\` varchar(36) NOT NULL, \`branch_id\` varchar(36) NULL, \`warehouse_id\` varchar(36) NOT NULL, \`warehouse_name\` varchar(255) NULL, \`sheet_number\` varchar(60) NOT NULL, \`status\` varchar(20) NOT NULL DEFAULT 'pending', \`freeze_stock\` tinyint NOT NULL DEFAULT 0, \`snapshot_at\` datetime NULL, \`count_date\` date NULL, \`started_at\` datetime NULL, \`started_by\` varchar(36) NULL, \`started_by_employee_id\` varchar(36) NULL, \`submitted_at\` datetime NULL, \`submitted_by\` varchar(36) NULL, \`submitted_by_employee_id\` varchar(36) NULL, \`returned_at\` datetime NULL, \`returned_by\` varchar(36) NULL, \`return_note\` text NULL, \`approved_at\` datetime NULL, \`approved_by\` varchar(36) NULL, \`inventory_adjustment_id\` varchar(36) NULL, \`adjustment_number\` varchar(50) NULL, \`posting_date\` date NULL, \`posting_note\` text NULL, \`lines_count\` int NOT NULL DEFAULT 0, \`counted_lines\` int NOT NULL DEFAULT 0, \`variance_lines\` int NOT NULL DEFAULT 0, \`flagged_lines\` int NOT NULL DEFAULT 0, ${TOTALS}, \`reversed_at\` datetime NULL, \`reversed_by\` varchar(36) NULL, \`reversal_reason\` text NULL, \`cancelled_at\` datetime NULL, \`cancelled_by\` varchar(36) NULL, \`notes\` text NULL, \`created_by\` varchar(36) NULL, \`updated_by\` varchar(36) NULL, UNIQUE INDEX \`IDX_stock_audit_sheets_number\` (\`sheet_number\`), INDEX \`IDX_stock_audit_sheets_audit\` (\`stock_audit_id\`), INDEX \`IDX_stock_audit_sheets_part\` (\`audit_branch_id\`), INDEX \`IDX_stock_audit_sheets_wh_status\` (\`warehouse_id\`, \`status\`), INDEX \`IDX_stock_audit_sheets_branch\` (\`branch_id\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`,
      );
      await q.query(
        'ALTER TABLE `stock_audit_sheets` ADD CONSTRAINT `FK_stock_audit_sheets_audit` FOREIGN KEY (`stock_audit_id`) REFERENCES `stock_audits`(`id`) ON DELETE CASCADE ON UPDATE NO ACTION',
      );
      await q.query(
        'ALTER TABLE `stock_audit_sheets` ADD CONSTRAINT `FK_stock_audit_sheets_part` FOREIGN KEY (`audit_branch_id`) REFERENCES `stock_audit_branches`(`id`) ON DELETE CASCADE ON UPDATE NO ACTION',
      );
    }
    if (!(await q.hasTable('stock_audit_assignees'))) {
      await q.query(
        `CREATE TABLE \`stock_audit_assignees\` (${BASE}, \`sheet_id\` varchar(36) NOT NULL, \`employee_id\` varchar(36) NOT NULL, \`assigned_by\` varchar(36) NULL, UNIQUE INDEX \`IDX_stock_audit_assignees_sheet_emp\` (\`sheet_id\`, \`employee_id\`), INDEX \`IDX_stock_audit_assignees_employee\` (\`employee_id\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`,
      );
      await q.query(
        'ALTER TABLE `stock_audit_assignees` ADD CONSTRAINT `FK_stock_audit_assignees_sheet` FOREIGN KEY (`sheet_id`) REFERENCES `stock_audit_sheets`(`id`) ON DELETE CASCADE ON UPDATE NO ACTION',
      );
    }
    if (!(await q.hasTable('stock_audit_lines'))) {
      await q.query(
        `CREATE TABLE \`stock_audit_lines\` (${BASE}, \`sheet_id\` varchar(36) NOT NULL, \`line_number\` int NOT NULL DEFAULT 1, \`product_id\` varchar(36) NOT NULL, \`product_code\` varchar(100) NULL, \`barcode\` varchar(100) NULL, \`product_name\` varchar(255) NULL, \`unit_name\` varchar(100) NULL, \`category_name\` varchar(255) NULL, \`is_extra\` tinyint NOT NULL DEFAULT 0, \`snapshot_qty\` decimal(18,3) NOT NULL DEFAULT 0, \`snapshot_mto_qty\` decimal(18,3) NOT NULL DEFAULT 0, \`snapshot_reserved_qty\` decimal(18,3) NOT NULL DEFAULT 0, \`unit_cost\` decimal(18,2) NOT NULL DEFAULT 0, \`expected_qty\` decimal(18,3) NULL, \`counted_qty\` decimal(18,3) NULL, \`variance_qty\` decimal(18,3) NOT NULL DEFAULT 0, \`variance_value\` decimal(18,2) NOT NULL DEFAULT 0, \`mto_flag\` tinyint NOT NULL DEFAULT 0, \`line_status\` varchar(20) NOT NULL DEFAULT 'pending', \`reason_code\` varchar(30) NULL, \`note\` text NULL, \`location\` varchar(100) NULL, \`last_counted_at\` datetime NULL, \`last_counted_by\` varchar(36) NULL, \`last_counted_by_employee_id\` varchar(36) NULL, UNIQUE INDEX \`IDX_stock_audit_lines_sheet_product\` (\`sheet_id\`, \`product_id\`), INDEX \`IDX_stock_audit_lines_product\` (\`product_id\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`,
      );
      await q.query(
        'ALTER TABLE `stock_audit_lines` ADD CONSTRAINT `FK_stock_audit_lines_sheet` FOREIGN KEY (`sheet_id`) REFERENCES `stock_audit_sheets`(`id`) ON DELETE CASCADE ON UPDATE NO ACTION',
      );
    }
    if (!(await q.hasTable('stock_audit_entries'))) {
      await q.query(
        `CREATE TABLE \`stock_audit_entries\` (${BASE}, \`sheet_id\` varchar(36) NOT NULL, \`line_id\` varchar(36) NOT NULL, \`product_id\` varchar(36) NOT NULL, \`qty\` decimal(18,3) NOT NULL DEFAULT 0, \`mode\` varchar(10) NOT NULL DEFAULT 'set', \`resulting_qty\` decimal(18,3) NOT NULL DEFAULT 0, \`source\` varchar(10) NOT NULL DEFAULT 'erp', \`user_id\` varchar(36) NULL, \`employee_id\` varchar(36) NULL, INDEX \`IDX_stock_audit_entries_sheet\` (\`sheet_id\`), INDEX \`IDX_stock_audit_entries_line\` (\`line_id\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`,
      );
      await q.query(
        'ALTER TABLE `stock_audit_entries` ADD CONSTRAINT `FK_stock_audit_entries_sheet` FOREIGN KEY (`sheet_id`) REFERENCES `stock_audit_sheets`(`id`) ON DELETE CASCADE ON UPDATE NO ACTION',
      );
    }

    // The adjustment an approved sheet posts points back at its sheet.
    if (!(await q.hasColumn('inventory_adjustments', 'source_type'))) {
      await q.query('ALTER TABLE `inventory_adjustments` ADD `source_type` varchar(40) NULL');
    }
    if (!(await q.hasColumn('inventory_adjustments', 'source_id'))) {
      await q.query('ALTER TABLE `inventory_adjustments` ADD `source_id` varchar(36) NULL');
      await q.query('CREATE INDEX `IDX_inventory_adjustments_source` ON `inventory_adjustments` (`source_id`)');
    }
    if (!(await q.hasColumn('inventory_adjustments', 'source_number'))) {
      await q.query('ALTER TABLE `inventory_adjustments` ADD `source_number` varchar(60) NULL');
    }

    // Permissions (INSERT IGNORE + NOT EXISTS keep re-runs safe).
    for (const [actions, requiredKey] of GRANTS) {
      for (const a of actions) {
        await q.query(
          `INSERT IGNORE INTO \`role_permissions\` (\`id\`, \`role_id\`, \`permission_key\`, \`created_at\`)
           SELECT UUID(), r.\`role_id\`, ?, NOW()
             FROM (SELECT DISTINCT \`role_id\` FROM \`role_permissions\` WHERE \`permission_key\` = ?) r
            WHERE NOT EXISTS (SELECT 1 FROM \`role_permissions\` x WHERE x.\`role_id\` = r.\`role_id\` AND x.\`permission_key\` = ?)`,
          [`stock_audits.${a}`, requiredKey, `stock_audits.${a}`],
        );
      }
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query("DELETE FROM `role_permissions` WHERE `permission_key` LIKE 'stock_audits.%'");
    if (await q.hasColumn('inventory_adjustments', 'source_number')) {
      await q.query('ALTER TABLE `inventory_adjustments` DROP COLUMN `source_number`');
    }
    if (await q.hasColumn('inventory_adjustments', 'source_id')) {
      await q.query('DROP INDEX `IDX_inventory_adjustments_source` ON `inventory_adjustments`');
      await q.query('ALTER TABLE `inventory_adjustments` DROP COLUMN `source_id`');
    }
    if (await q.hasColumn('inventory_adjustments', 'source_type')) {
      await q.query('ALTER TABLE `inventory_adjustments` DROP COLUMN `source_type`');
    }
    await q.query('DROP TABLE IF EXISTS `stock_audit_entries`');
    await q.query('DROP TABLE IF EXISTS `stock_audit_lines`');
    await q.query('DROP TABLE IF EXISTS `stock_audit_assignees`');
    await q.query('DROP TABLE IF EXISTS `stock_audit_sheets`');
    await q.query('DROP TABLE IF EXISTS `stock_audit_branches`');
    await q.query('DROP TABLE IF EXISTS `stock_audits`');
  }
}
