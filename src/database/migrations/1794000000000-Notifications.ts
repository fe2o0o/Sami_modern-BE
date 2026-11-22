import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * In-app notifications (one row per recipient user). Additive only.
 */
export class Notifications1794000000000 implements MigrationInterface {
  name = 'Notifications1794000000000';

  public async up(q: QueryRunner): Promise<void> {
    if (await q.hasTable('notifications')) return;
    await q.query(
      `CREATE TABLE \`notifications\` (
        \`id\` varchar(36) NOT NULL,
        \`user_id\` varchar(36) NOT NULL,
        \`type\` varchar(60) NOT NULL,
        \`severity\` varchar(20) NOT NULL DEFAULT 'info',
        \`title\` varchar(255) NOT NULL,
        \`body\` text NULL,
        \`params\` json NULL,
        \`link\` varchar(500) NULL,
        \`entity_type\` varchar(60) NULL,
        \`entity_id\` varchar(36) NULL,
        \`branch_id\` varchar(36) NULL,
        \`actor_user_id\` varchar(36) NULL,
        \`dedupe_key\` varchar(150) NULL,
        \`read_at\` datetime NULL,
        \`created_at\` timestamp(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
        INDEX \`IDX_notifications_user_read\` (\`user_id\`, \`read_at\`),
        UNIQUE INDEX \`UQ_notifications_user_dedupe\` (\`user_id\`, \`dedupe_key\`),
        INDEX \`IDX_notifications_created\` (\`created_at\`),
        PRIMARY KEY (\`id\`)
      ) ENGINE=InnoDB`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('DROP TABLE IF EXISTS `notifications`');
  }
}
