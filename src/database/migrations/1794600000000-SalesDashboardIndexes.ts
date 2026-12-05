
import {
  MigrationInterface,
  QueryRunner,
  TableIndex,
} from 'typeorm';

export class SalesDashboardIndexes1794600000000
  implements MigrationInterface
{
  name = 'SalesDashboardIndexes1794600000000';

  private readonly indexes = [
    {
      table: 'sales_invoices',
      name: 'IDX_sales_invoices_status_date_branch',
      columns: ['status', 'invoice_date', 'branch_id'],
    },
    {
      table: 'sales_returns',
      name: 'IDX_sales_returns_status_date_branch',
      columns: ['status', 'return_date', 'branch_id'],
    },
    {
      table: 'sales_deliveries',
      name: 'IDX_sales_deliveries_date_branch',
      columns: ['delivery_date', 'branch_id'],
    },
  ];

  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const item of this.indexes) {
      const table = await queryRunner.getTable(item.table);

      if (!table) {
        throw new Error(`Table ${item.table} does not exist`);
      }

      const exists = table.indices.some(
        (index) => index.name === item.name,
      );

      if (!exists) {
        await queryRunner.createIndex(
          item.table,
          new TableIndex({
            name: item.name,
            columnNames: item.columns,
          }),
        );
      }
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const item of [...this.indexes].reverse()) {
      const table = await queryRunner.getTable(item.table);

      if (!table) continue;

      const existingIndex = table.indices.find(
        (index) => index.name === item.name,
      );

      if (existingIndex) {
        await queryRunner.dropIndex(item.table, existingIndex);
      }
    }
  }
}
