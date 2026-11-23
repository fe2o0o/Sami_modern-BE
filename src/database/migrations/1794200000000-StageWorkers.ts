import { MigrationInterface, QueryRunner } from 'typeorm';

const BASE = `\`id\` varchar(36) NOT NULL, \`created_at\` timestamp(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), \`updated_at\` timestamp(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6), \`deleted_at\` timestamp(6) NULL, \`version\` int NOT NULL DEFAULT '1'`;

/**
 * Several workers per manufacturing stage, each with his own rate. Existing
 * single-worker stages are copied in as one worker each (rate + booked wage),
 * so their wages / statements stay the same.
 */
export class StageWorkers1794200000000 implements MigrationInterface {
  name = 'StageWorkers1794200000000';

  public async up(q: QueryRunner): Promise<void> {
    if (!(await q.hasTable('manufacturing_order_stage_workers'))) {
      await q.query(
        `CREATE TABLE \`manufacturing_order_stage_workers\` (${BASE}, \`order_stage_id\` varchar(36) NOT NULL, \`manufacturing_order_id\` varchar(36) NOT NULL, \`employee_id\` varchar(36) NOT NULL, \`employee_name\` varchar(150) NULL, \`unit_wage\` decimal(18,2) NOT NULL DEFAULT 0, \`wage_amount\` decimal(18,2) NOT NULL DEFAULT 0, INDEX \`IDX_mosw_stage\` (\`order_stage_id\`), INDEX \`IDX_mosw_order\` (\`manufacturing_order_id\`), INDEX \`IDX_mosw_employee\` (\`employee_id\`), PRIMARY KEY (\`id\`)) ENGINE=InnoDB`,
      );
      await q.query(
        `INSERT INTO \`manufacturing_order_stage_workers\` (\`id\`, \`order_stage_id\`, \`manufacturing_order_id\`, \`employee_id\`, \`employee_name\`, \`unit_wage\`, \`wage_amount\`)
         SELECT UUID(), s.id, s.manufacturing_order_id, s.employee_id, s.employee_name, COALESCE(s.unit_wage, 0), COALESCE(s.wage_amount, 0)
         FROM \`manufacturing_order_stages\` s WHERE s.employee_id IS NOT NULL AND s.deleted_at IS NULL`,
      );
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('DROP TABLE IF EXISTS `manufacturing_order_stage_workers`');
  }
}
