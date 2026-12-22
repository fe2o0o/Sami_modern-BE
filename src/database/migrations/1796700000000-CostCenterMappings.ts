import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Cost centers (phase 2 — automatic tagging):
 *  - `branches.sales_cost_center_id` — sales invoices / deliveries / returns of the branch;
 *  - `departments.cost_center_id` and `employees.cost_center_id` (employee wins) — payroll;
 *  - `manufacturing_stages.cost_center_id` — workers' stage wages;
 *  - `warehouses.cost_center_id` — stock adjustments (shortage / surplus);
 *  - accounting settings: internal-production and external-manufacturing centers,
 *    and `require_cost_center` (off by default).
 * Check-then-DDL (prod is MySQL).
 */
export class CostCenterMappings1796700000000 implements MigrationInterface {
  name = 'CostCenterMappings1796700000000';

  private readonly columns: [string, string, string][] = [
    ['branches', 'sales_cost_center_id', 'varchar(36) NULL'],
    ['departments', 'cost_center_id', 'varchar(36) NULL'],
    ['employees', 'cost_center_id', 'varchar(36) NULL'],
    ['manufacturing_stages', 'cost_center_id', 'varchar(36) NULL'],
    ['warehouses', 'cost_center_id', 'varchar(36) NULL'],
    [
      'accounting_settings',
      'internal_production_cost_center_id',
      'varchar(36) NULL',
    ],
    [
      'accounting_settings',
      'external_manufacturing_cost_center_id',
      'varchar(36) NULL',
    ],
    [
      'accounting_settings',
      'require_cost_center',
      'tinyint NOT NULL DEFAULT 0',
    ],
  ];

  public async up(q: QueryRunner): Promise<void> {
    for (const [table, column, ddl] of this.columns) {
      if (!(await q.hasColumn(table, column)))
        await q.query(`ALTER TABLE \`${table}\` ADD \`${column}\` ${ddl}`);
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    for (const [table, column] of [...this.columns].reverse()) {
      if (await q.hasColumn(table, column))
        await q.query(`ALTER TABLE \`${table}\` DROP COLUMN \`${column}\``);
    }
  }
}
