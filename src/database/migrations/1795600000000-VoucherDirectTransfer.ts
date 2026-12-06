import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * «تحويل مباشر»: a customer pays a supplier directly (money never passes the
 * treasury). One voucher = a receipt in the customer's account AND a payment in
 * the supplier's: payment_method gains 'direct' + the other party's id/name.
 * Check-then-DDL (MySQL has no ADD COLUMN IF NOT EXISTS) — safe to re-run.
 */
export class VoucherDirectTransfer1795600000000 implements MigrationInterface {
  name = 'VoucherDirectTransfer1795600000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query("ALTER TABLE `vouchers` MODIFY `payment_method` enum ('treasury','bank','direct') NOT NULL");
    if (!(await q.hasColumn('vouchers', 'counterparty_id'))) {
      await q.query('ALTER TABLE `vouchers` ADD `counterparty_id` varchar(36) NULL AFTER `bank_account_id`');
    }
    if (!(await q.hasColumn('vouchers', 'counterparty_name'))) {
      await q.query('ALTER TABLE `vouchers` ADD `counterparty_name` varchar(255) NULL AFTER `counterparty_id`');
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    for (const c of ['counterparty_name', 'counterparty_id']) {
      if (await q.hasColumn('vouchers', c)) await q.query(`ALTER TABLE \`vouchers\` DROP COLUMN \`${c}\``);
    }
    // Fails if direct vouchers exist — reverse/delete them first.
    await q.query("ALTER TABLE `vouchers` MODIFY `payment_method` enum ('treasury','bank') NOT NULL");
  }
}
