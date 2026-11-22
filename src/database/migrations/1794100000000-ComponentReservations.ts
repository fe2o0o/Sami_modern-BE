import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Manufacturing components are reserved from «بدء التنفيذ» until production
 * issues them (or the order is cancelled). Each component line keeps how much
 * it holds and where. Additive only — orders already in progress hold nothing
 * until they are edited / started again.
 */
export class ComponentReservations1794100000000 implements MigrationInterface {
  name = 'ComponentReservations1794100000000';

  public async up(q: QueryRunner): Promise<void> {
    if (!(await q.hasColumn('manufacturing_order_components', 'reserved_quantity'))) {
      await q.query('ALTER TABLE `manufacturing_order_components` ADD `reserved_quantity` decimal(18,3) NOT NULL DEFAULT 0');
      await q.query('ALTER TABLE `manufacturing_order_components` ADD `reserved_warehouse_id` varchar(36) NULL');
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('ALTER TABLE `manufacturing_order_components` DROP COLUMN `reserved_warehouse_id`');
    await q.query('ALTER TABLE `manufacturing_order_components` DROP COLUMN `reserved_quantity`');
  }
}
