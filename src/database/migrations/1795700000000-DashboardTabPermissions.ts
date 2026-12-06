import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * One permission per dashboard tab, plus the AI assistant.
 *  - Sales, purchases, inventory and manufacturing tabs used to open with the
 *    area permission alone. Each now has its own key, granted here to the roles
 *    that already hold that area permission, so nobody loses a tab.
 *  - The AI assistant used to be open to every signed-in user. It now needs
 *    `ai_assistant.view`, granted here to every existing role for the same reason.
 * Financial (`financial_center.view`) and HR (`hr_dashboard.view`) already had
 * their own keys. Admin is super-admin and needs no grant.
 */
const FROM_AREA: [string, string][] = [
  ['sales_dashboard.view', 'sales_invoices.view'],
  ['purchase_dashboard.view', 'purchase_invoices.view'],
  ['inventory_dashboard.view', 'stock.view'],
  ['manufacturing_dashboard.view', 'manufacturing.view'],
];

export class DashboardTabPermissions1795700000000 implements MigrationInterface {
  name = 'DashboardTabPermissions1795700000000';

  public async up(q: QueryRunner): Promise<void> {
    for (const [key, area] of FROM_AREA) {
      await q.query(
        `INSERT IGNORE INTO \`role_permissions\` (\`id\`, \`role_id\`, \`permission_key\`, \`created_at\`)
         SELECT UUID(), r.\`role_id\`, ?, NOW()
           FROM (SELECT DISTINCT \`role_id\` FROM \`role_permissions\` WHERE \`permission_key\` = ?) r`,
        [key, area],
      );
    }
    await q.query(
      `INSERT IGNORE INTO \`role_permissions\` (\`id\`, \`role_id\`, \`permission_key\`, \`created_at\`)
       SELECT UUID(), \`id\`, 'ai_assistant.view', NOW() FROM \`roles\` WHERE \`deleted_at\` IS NULL`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `DELETE FROM \`role_permissions\` WHERE \`permission_key\` IN (?, ?, ?, ?, 'ai_assistant.view')`,
      FROM_AREA.map(([key]) => key),
    );
  }
}
