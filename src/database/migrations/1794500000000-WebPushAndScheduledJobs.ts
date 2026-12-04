import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Notifications, phase 5: Web Push devices (`push_subscriptions`), a small
 * key/value store for the generated VAPID keys (`system_settings`) and the
 * daily-job claims (`scheduled_job_runs`). Additive only.
 */
export class WebPushAndScheduledJobs1794500000000 implements MigrationInterface {
  name = 'WebPushAndScheduledJobs1794500000000';

  public async up(q: QueryRunner): Promise<void> {
    if (!(await q.hasTable('push_subscriptions'))) {
      await q.query(
        `CREATE TABLE \`push_subscriptions\` (
          \`id\` varchar(36) NOT NULL,
          \`user_id\` varchar(36) NULL,
          \`employee_id\` varchar(36) NULL,
          \`endpoint\` text NOT NULL,
          \`endpoint_hash\` char(64) NOT NULL,
          \`p256dh\` varchar(120) NOT NULL,
          \`auth\` varchar(60) NOT NULL,
          \`user_agent\` varchar(200) NULL,
          \`muted_until\` timestamp NULL,
          \`failures\` int NOT NULL DEFAULT 0,
          \`last_success_at\` timestamp NULL,
          \`created_at\` timestamp(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          \`updated_at\` timestamp(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
          PRIMARY KEY (\`id\`),
          UNIQUE INDEX \`UQ_push_subscriptions_endpoint\` (\`endpoint_hash\`),
          INDEX \`IDX_push_subscriptions_user\` (\`user_id\`),
          INDEX \`IDX_push_subscriptions_employee\` (\`employee_id\`)
        ) ENGINE=InnoDB`,
      );
    }
    if (!(await q.hasTable('system_settings'))) {
      await q.query(
        `CREATE TABLE \`system_settings\` (
          \`key\` varchar(80) NOT NULL,
          \`value\` text NOT NULL,
          \`updated_at\` timestamp(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
          PRIMARY KEY (\`key\`)
        ) ENGINE=InnoDB`,
      );
    }
    if (!(await q.hasTable('scheduled_job_runs'))) {
      await q.query(
        `CREATE TABLE \`scheduled_job_runs\` (
          \`job\` varchar(60) NOT NULL,
          \`run_date\` date NOT NULL,
          \`started_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
          \`finished_at\` timestamp NULL,
          \`result\` varchar(500) NULL,
          PRIMARY KEY (\`job\`, \`run_date\`)
        ) ENGINE=InnoDB`,
      );
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('DROP TABLE IF EXISTS `scheduled_job_runs`');
    await q.query('DROP TABLE IF EXISTS `system_settings`');
    await q.query('DROP TABLE IF EXISTS `push_subscriptions`');
  }
}
