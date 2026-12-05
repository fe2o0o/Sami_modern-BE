import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The estimated total cost of a manufacturing order, snapshotted at production
 * (before the actual cost replaces it), so the dashboard can compare estimated
 * vs actual. Orders produced earlier keep NULL — there is no reliable way to
 * rebuild their estimate after the fact.
 */
export class ManufacturingEstimateSnapshot1795200000000 implements MigrationInterface {
  name = 'ManufacturingEstimateSnapshot1795200000000';

  public async up(q: QueryRunner): Promise<void> {
    const cols = (await q.query("SHOW COLUMNS FROM `manufacturing_orders` LIKE 'estimated_cost'")) as unknown[];
    if (!cols.length) await q.query('ALTER TABLE `manufacturing_orders` ADD `estimated_cost` decimal(18,2) NULL');
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('ALTER TABLE `manufacturing_orders` DROP COLUMN `estimated_cost`');
  }
}
