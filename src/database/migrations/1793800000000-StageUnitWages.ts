import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Stage prices (سعر المرحلة): a default worker wage per produced unit on each
 * manufacturing stage, and the wage on each product's route line — together with
 * the BOM they give a manufactured product its ESTIMATED cost. Additive only.
 */
export class StageUnitWages1793800000000 implements MigrationInterface {
  name = 'StageUnitWages1793800000000';

  public async up(q: QueryRunner): Promise<void> {
    if (!(await q.hasColumn('manufacturing_stages', 'default_unit_wage'))) {
      await q.query('ALTER TABLE `manufacturing_stages` ADD `default_unit_wage` decimal(18,2) NULL');
    }
    if (!(await q.hasColumn('product_stages', 'unit_wage'))) {
      await q.query('ALTER TABLE `product_stages` ADD `unit_wage` decimal(18,2) NULL');
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('ALTER TABLE `product_stages` DROP COLUMN `unit_wage`');
    await q.query('ALTER TABLE `manufacturing_stages` DROP COLUMN `default_unit_wage`');
  }
}
