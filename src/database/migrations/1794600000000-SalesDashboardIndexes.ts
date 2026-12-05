
import { MigrationInterface, QueryRunner } from 'typeorm';

export class SalesDashboardIndexes1794600000000
  implements MigrationInterface {

  name = 'SalesDashboardIndexes1794600000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const indexes = [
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

    for (const index of indexes) {
      const exists = await queryRunner.hasIndex(
        index.table,
        index.name,
      );

      if (!exists) {
        await queryRunner.createIndex(
          index.table,
          new (await import('typeorm')).TableIndex({
            name: index.name,
            columnNames: index.columns,
          }),
        );
      }
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const indexes = [
      {
        table: 'sales_invoices',
        name: 'IDX_sales_invoices_status_date_branch',
      },
      {
        table: 'sales_returns',
        name: 'IDX_sales_returns_status_date_branch',
      },
      {
        table: 'sales_deliveries',
        name: 'IDX_sales_deliveries_date_branch',
      },
    ];

    for (const index of indexes) {
      const exists = await queryRunner.hasIndex(
        index.table,
        index.name,
      );

      if (exists) {
        await queryRunner.dropIndex(index.table, index.name);
      }
    }
  }
}
