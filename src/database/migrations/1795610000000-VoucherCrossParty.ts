import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Vouchers in either direction for either party: a payment voucher to a
 * customer (refund) and a receipt voucher from a supplier (refund). Their
 * subledger rows need a type: customer 'payment', supplier 'receipt'.
 * MODIFY is idempotent — safe to re-run.
 */
export class VoucherCrossParty1795610000000 implements MigrationInterface {
  name = 'VoucherCrossParty1795610000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      "ALTER TABLE `customer_transactions` MODIFY `type` enum ('opening_balance','sales_invoice','sales_return','receipt','adjustment','reversal','payment') NOT NULL",
    );
    await q.query(
      "ALTER TABLE `supplier_transactions` MODIFY `type` enum ('opening_balance','purchase_invoice','purchase_return','payment','adjustment','reversal','manufacturing_fee','receipt') NOT NULL",
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    // Fails if such rows exist — reverse those vouchers first.
    await q.query(
      "ALTER TABLE `supplier_transactions` MODIFY `type` enum ('opening_balance','purchase_invoice','purchase_return','payment','adjustment','reversal','manufacturing_fee') NOT NULL",
    );
    await q.query(
      "ALTER TABLE `customer_transactions` MODIFY `type` enum ('opening_balance','sales_invoice','sales_return','receipt','adjustment','reversal') NOT NULL",
    );
  }
}
