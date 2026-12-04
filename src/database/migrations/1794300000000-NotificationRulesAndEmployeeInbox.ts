import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Notifications, phase 2:
 *  - employee inbox («بوابة الموظف»): `notifications.employee_id`, `user_id` becomes nullable
 *  - admin rules per event («إعدادات الإشعارات»): `notification_rules`
 * Additive only.
 */
export class NotificationRulesAndEmployeeInbox1794300000000 implements MigrationInterface {
  name = 'NotificationRulesAndEmployeeInbox1794300000000';

  public async up(q: QueryRunner): Promise<void> {
    if (!(await q.hasColumn('notifications', 'employee_id'))) {
      await q.query('ALTER TABLE `notifications` MODIFY `user_id` varchar(36) NULL');
      await q.query('ALTER TABLE `notifications` ADD `employee_id` varchar(36) NULL AFTER `user_id`');
      await q.query('CREATE INDEX `IDX_notifications_employee_read` ON `notifications` (`employee_id`, `read_at`)');
      await q.query('CREATE UNIQUE INDEX `UQ_notifications_employee_dedupe` ON `notifications` (`employee_id`, `dedupe_key`)');
    }
    if (!(await q.hasTable('notification_rules'))) {
      await q.query(
        `CREATE TABLE \`notification_rules\` (
          \`type\` varchar(60) NOT NULL,
          \`enabled\` tinyint NOT NULL DEFAULT 1,
          \`notify_permission_holders\` tinyint NOT NULL DEFAULT 1,
          \`notify_employee\` tinyint NOT NULL DEFAULT 0,
          \`branch_scoped\` tinyint NOT NULL DEFAULT 1,
          \`role_ids\` json NULL,
          \`user_ids\` json NULL,
          \`updated_by\` varchar(36) NULL,
          \`updated_at\` timestamp(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
          PRIMARY KEY (\`type\`)
        ) ENGINE=InnoDB`,
      );
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('DROP TABLE IF EXISTS `notification_rules`');
    await q.query('DELETE FROM `notifications` WHERE `user_id` IS NULL');
    await q.query('DROP INDEX `UQ_notifications_employee_dedupe` ON `notifications`');
    await q.query('DROP INDEX `IDX_notifications_employee_read` ON `notifications`');
    await q.query('ALTER TABLE `notifications` DROP COLUMN `employee_id`');
    await q.query('ALTER TABLE `notifications` MODIFY `user_id` varchar(36) NOT NULL');
  }
}
