
import {
  MigrationInterface,
  QueryRunner,
  TableIndex,
} from 'typeorm';

/**
 * Indexes behind the purchase dashboard's aggregates:
 * - Purchase documents: status + date + branch
 * - Purchase invoice items: product lookup
 */
export class PurchaseDashboardIndexes1794900000000
  implements MigrationInterface
{
  name = 'PurchaseDashboardIndexes1794900000000';

  private readonly indexes = [
    {
      table: 'purchase_invoices',
      name: 'IDX_purchase_invoices_status_date_branch',
      columns: ['status', 'invoice_date', 'branch_id'],
    },
    {
      table: 'purchase_returns',
      name: 'IDX_purchase_returns_status_date_branch',
      columns: ['status', 'return_date', 'branch_id'],
    },
    {
      table: 'purchase_invoice_items',
      name: 'IDX_purchase_invoice_items_product',
      columns: ['product_id'],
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
