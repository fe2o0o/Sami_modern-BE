import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Stage moves from the employee portal («التصنيع»): the operations supervisor may
 * not be an ERP user, so who started / finished a stage is also kept by name.
 * Additive only.
 */
export class StageMoverLabels1794000000000 implements MigrationInterface {
  name = 'StageMoverLabels1794000000000';

  public async up(q: QueryRunner): Promise<void> {
    if (!(await q.hasColumn('manufacturing_order_stages', 'started_by_label'))) {
      await q.query('ALTER TABLE `manufacturing_order_stages` ADD `started_by_label` varchar(150) NULL');
      await q.query('ALTER TABLE `manufacturing_order_stages` ADD `completed_by_label` varchar(150) NULL');
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('ALTER TABLE `manufacturing_order_stages` DROP COLUMN `completed_by_label`');
    await q.query('ALTER TABLE `manufacturing_order_stages` DROP COLUMN `started_by_label`');
  }
}
