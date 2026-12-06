import { randomUUID } from 'crypto';
import { MigrationInterface, QueryRunner } from 'typeorm';

const BASE = `\`id\` varchar(36) NOT NULL, \`created_at\` timestamp(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), \`updated_at\` timestamp(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6), \`deleted_at\` timestamp(6) NULL, \`version\` int NOT NULL DEFAULT '1'`;

const STARTER_FIELDS: [key: string, ar: string, en: string, type: string, required: boolean, unit: string | null][] = [
  ['dimensions', 'الأبعاد', 'Dimensions', 'text', true, 'سم'],
  ['materials', 'الخامات', 'Materials', 'textarea', false, null],
  ['finishing', 'التشطيب', 'Finishing', 'text', false, null],
  ['color', 'اللون', 'Color', 'color', false, null],
  ['color_code', 'كود / اسم اللون', 'Color code / name', 'text', false, null],
  ['accessories', 'الإكسسوارات', 'Accessories', 'textarea', false, null],
  ['internal_configuration', 'التقسيم الداخلي', 'Internal configuration', 'textarea', false, null],
  ['special_instructions', 'تعليمات خاصة', 'Special instructions', 'textarea', false, null],
];

const ALL = ['view', 'create', 'edit', 'review', 'print', 'upload_signed', 'confirm', 'cancel', 'change_request', 'manage_templates', 'view_cost'];
const SALES = ['view', 'create', 'edit', 'print', 'upload_signed'];

/**
 * Contracts & Custom Orders — phase 1. Additive only: new tables, a starter
 * specification template («تفصيل عام», editable), and the `contracts.*`
 * permissions (sales roles: view/create/edit/print/upload; roles that can
 * reverse invoices: all). No existing table is changed.
 */
export class SalesContracts1795400000000 implements MigrationInterface {
  name = 'SalesContracts1795400000000';

  public async up(q: QueryRunner): Promise<void> {
    if (!(await q.hasTable('spec_templates'))) {
      await q.query(
        `CREATE TABLE \`spec_templates\` (${BASE}, \`name_ar\` varchar(150) NOT NULL, \`name_en\` varchar(150) NULL, \`description\` text NULL, \`category_id\` varchar(36) NULL, \`is_default\` tinyint NOT NULL DEFAULT 0, \`is_active\` tinyint NOT NULL DEFAULT 1, \`created_by\` varchar(36) NULL, \`updated_by\` varchar(36) NULL, INDEX \`IDX_spec_templates_category\` (\`category_id\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`,
      );
    }
    if (!(await q.hasTable('spec_template_fields'))) {
      await q.query(
        `CREATE TABLE \`spec_template_fields\` (${BASE}, \`template_id\` varchar(36) NOT NULL, \`field_key\` varchar(60) NOT NULL, \`label_ar\` varchar(150) NOT NULL, \`label_en\` varchar(150) NULL, \`field_type\` varchar(20) NOT NULL DEFAULT 'text', \`required\` tinyint NOT NULL DEFAULT 0, \`options\` json NULL, \`unit\` varchar(30) NULL, \`sort_order\` int NOT NULL DEFAULT 0, \`validation\` json NULL, INDEX \`IDX_spec_template_fields_template\` (\`template_id\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`,
      );
      await q.query(
        'ALTER TABLE `spec_template_fields` ADD CONSTRAINT `FK_spec_template_fields_template` FOREIGN KEY (`template_id`) REFERENCES `spec_templates`(`id`) ON DELETE CASCADE ON UPDATE NO ACTION',
      );
    }
    if (!(await q.hasTable('sales_contracts'))) {
      await q.query(
        `CREATE TABLE \`sales_contracts\` (${BASE}, \`contract_number\` varchar(50) NOT NULL, \`sales_invoice_id\` varchar(36) NOT NULL, \`invoice_number\` varchar(50) NULL, \`invoice_date\` date NOT NULL, \`customer_id\` varchar(36) NOT NULL, \`customer_name\` varchar(255) NULL, \`branch_id\` varchar(36) NULL, \`fiscal_year_id\` varchar(36) NULL, \`contract_date\` date NOT NULL, \`expected_delivery_date\` date NULL, \`status\` varchar(30) NOT NULL DEFAULT 'draft', \`revision\` int NOT NULL DEFAULT 1, \`notes\` text NULL, \`internal_notes\` text NULL, \`signature_date\` date NULL, \`reviewed_at\` datetime NULL, \`reviewed_by\` varchar(36) NULL, \`confirmed_at\` datetime NULL, \`confirmed_by\` varchar(36) NULL, \`cancelled_at\` datetime NULL, \`cancelled_by\` varchar(36) NULL, \`cancel_reason\` text NULL, \`created_by\` varchar(36) NULL, \`updated_by\` varchar(36) NULL, \`deleted_by\` varchar(36) NULL, UNIQUE INDEX \`IDX_sales_contracts_number\` (\`contract_number\`), INDEX \`IDX_sales_contracts_invoice\` (\`sales_invoice_id\`), INDEX \`IDX_sales_contracts_customer\` (\`customer_id\`), INDEX \`IDX_sales_contracts_branch\` (\`branch_id\`), INDEX \`IDX_sales_contracts_status\` (\`status\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`,
      );
    }
    if (!(await q.hasTable('sales_contract_items'))) {
      await q.query(
        `CREATE TABLE \`sales_contract_items\` (${BASE}, \`contract_id\` varchar(36) NOT NULL, \`line_number\` int NOT NULL DEFAULT 1, \`sales_invoice_item_id\` varchar(36) NOT NULL, \`product_id\` varchar(36) NOT NULL, \`product_code\` varchar(100) NULL, \`product_name\` varchar(255) NULL, \`unit_name\` varchar(100) NULL, \`description\` text NULL, \`quantity\` decimal(18,3) NOT NULL DEFAULT 0, \`unit_price\` decimal(18,2) NOT NULL DEFAULT 0, \`line_net\` decimal(18,2) NOT NULL DEFAULT 0, \`template_id\` varchar(36) NULL, \`current_version_id\` varchar(36) NULL, \`approved_version_id\` varchar(36) NULL, INDEX \`IDX_sales_contract_items_contract\` (\`contract_id\`), INDEX \`IDX_sales_contract_items_invoice_item\` (\`sales_invoice_item_id\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`,
      );
      await q.query(
        'ALTER TABLE `sales_contract_items` ADD CONSTRAINT `FK_sales_contract_items_contract` FOREIGN KEY (`contract_id`) REFERENCES `sales_contracts`(`id`) ON DELETE CASCADE ON UPDATE NO ACTION',
      );
    }
    if (!(await q.hasTable('sales_contract_item_versions'))) {
      await q.query(
        `CREATE TABLE \`sales_contract_item_versions\` (${BASE}, \`contract_item_id\` varchar(36) NOT NULL, \`version_no\` int NOT NULL DEFAULT 1, \`status\` varchar(20) NOT NULL DEFAULT 'draft', \`template_id\` varchar(36) NULL, \`template_name\` varchar(150) NULL, \`fields\` json NOT NULL, \`values\` json NOT NULL, \`approved_at\` datetime NULL, \`approved_by\` varchar(36) NULL, \`created_by\` varchar(36) NULL, \`updated_by\` varchar(36) NULL, INDEX \`IDX_sales_contract_item_versions_item\` (\`contract_item_id\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`,
      );
    }
    if (!(await q.hasTable('sales_contract_events'))) {
      await q.query(
        `CREATE TABLE \`sales_contract_events\` (${BASE}, \`contract_id\` varchar(36) NOT NULL, \`action\` varchar(40) NOT NULL, \`from_status\` varchar(30) NULL, \`to_status\` varchar(30) NULL, \`note\` text NULL, \`user_id\` varchar(36) NULL, INDEX \`IDX_sales_contract_events_contract\` (\`contract_id\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`,
      );
    }

    // Starter template (editable / replaceable by admins).
    const [{ n }] = (await q.query('SELECT COUNT(*) n FROM `spec_templates`')) as { n: string }[];
    if (!Number(n)) {
      const tid = randomUUID();
      await q.query('INSERT INTO `spec_templates` (`id`, `name_ar`, `name_en`, `description`, `is_default`, `is_active`) VALUES (?, ?, ?, ?, 1, 1)', [
        tid,
        'تفصيل عام',
        'General custom item',
        'قالب البداية — عدّله أو أضف قوالب لكل نوع (دولاب، مطبخ، غرفة نوم…)',
      ]);
      let order = 0;
      for (const [key, ar, en, type, required, unit] of STARTER_FIELDS) {
        await q.query(
          'INSERT INTO `spec_template_fields` (`id`, `template_id`, `field_key`, `label_ar`, `label_en`, `field_type`, `required`, `unit`, `sort_order`) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [randomUUID(), tid, key, ar, en, type, required ? 1 : 0, unit, ++order],
        );
      }
    }

    // Permissions (role_permissions is keyed by role + key; INSERT IGNORE keeps re-runs safe).
    const grant = async (keys: string[], requiredKey: string) => {
      for (const k of keys) {
        await q.query(
          `INSERT IGNORE INTO \`role_permissions\` (\`id\`, \`role_id\`, \`permission_key\`, \`created_at\`)
           SELECT UUID(), r.\`role_id\`, ?, NOW()
             FROM (SELECT DISTINCT \`role_id\` FROM \`role_permissions\` WHERE \`permission_key\` = ?) r
            WHERE NOT EXISTS (SELECT 1 FROM \`role_permissions\` x WHERE x.\`role_id\` = r.\`role_id\` AND x.\`permission_key\` = ?)`,
          [`contracts.${k}`, requiredKey, `contracts.${k}`],
        );
      }
    };
    await grant(SALES, 'sales_invoices.post');
    await grant(ALL, 'sales_invoices.reverse');
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query("DELETE FROM `role_permissions` WHERE `permission_key` LIKE 'contracts.%'");
    await q.query('DROP TABLE IF EXISTS `sales_contract_events`');
    await q.query('DROP TABLE IF EXISTS `sales_contract_item_versions`');
    await q.query('DROP TABLE IF EXISTS `sales_contract_items`');
    await q.query('DROP TABLE IF EXISTS `sales_contracts`');
    await q.query('DROP TABLE IF EXISTS `spec_template_fields`');
    await q.query('DROP TABLE IF EXISTS `spec_templates`');
  }
}
