/**
 * ONE-OFF FIX — cash sales returns posted before the statement fix (39a6c58) wrote
 * only the cashbook, so the customer statement shows the cash sale (invoice +
 * receipt) but not its return. This adds the two rows the posting now writes:
 *   «مردود مبيعات نقدي …»     SALES_RETURN credit = total
 *   «رد قيمة مردود نقدي …»    PAYMENT      debit  = total
 * Net zero — every customer BALANCE stays exactly the same; only the statement
 * gains the lines. No journal entry or cashbook row is created or changed.
 *
 * A return is picked when ALL hold:
 *   - payment type cash, status POSTED (a reversed return is left alone: it nets to
 *     zero, and its reversal had nothing to undo), total > 0;
 *   - it has NO customer_transactions row yet (so a second run is a no-op).
 *
 * SAFE BY DEFAULT — dry run prints the plan and changes nothing.
 *   Dry run:  node dist/scripts/fix-cash-return-statement.js
 *   Apply:    node dist/scripts/fix-cash-return-statement.js --apply --confirm=<DB_DATABASE>
 *   Undo:     node dist/scripts/fix-cash-return-statement.js --revert --confirm=<DB_DATABASE>
 * The ids of the added rows are kept in `fix_cash_return_statement_backup` so --revert
 * deletes exactly those. Each run is ONE transaction (all or nothing). Take a backup first:
 *   mysqldump --no-tablespaces -u <user> -p <DB_DATABASE> > backup-before-cash-return-statement.sql
 */
import { NestFactory } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { AppModule } from '../app.module';
import { CustomerTransaction } from '../modules/customer/entities/customer-transaction.entity';
import { CustomerTransactionType } from '../modules/customer/enums/customer-transaction.enum';
import { JournalSourceType } from '../modules/journal-entry/enums/journal-entry.enum';

const BACKUP = 'fix_cash_return_statement_backup';

interface Row {
  id: string;
  return_number: string;
  return_date: string;
  customer_id: string;
  customer_code: string | null;
  customer_name: string | null;
  total_amount: string;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const revert = args.includes('--revert');
  const confirm = args.find((a) => a.startsWith('--confirm='))?.split('=')[1];

  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  try {
    const ds = app.get(DataSource);
    const dbName = String(ds.options.database ?? '');
    const mode = revert ? 'REVERT' : apply ? 'APPLY' : 'DRY RUN';
    console.log(`DB: ${dbName} · mode: ${mode}`);
    if ((apply || revert) && confirm !== dbName) {
      console.error(`Refusing to ${revert ? 'revert' : 'apply'}: pass --confirm=${dbName} to confirm the target database.`);
      process.exitCode = 1;
      return;
    }
    if (revert) {
      await runRevert(ds);
      return;
    }

    const rows: Row[] = await ds.query(
      `SELECT r.id, r.return_number, DATE_FORMAT(r.return_date, '%Y-%m-%d') return_date, r.customer_id,
              c.code customer_code, c.name customer_name, r.total_amount
         FROM sales_returns r
         LEFT JOIN customers c ON c.id = r.customer_id
        WHERE r.payment_type = 'cash' AND r.status = 'posted' AND r.total_amount > 0 AND r.deleted_at IS NULL
          AND r.return_number IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM customer_transactions t WHERE t.source_type = 'sales_return' AND t.source_id = r.id)
        ORDER BY r.return_date, r.return_number`,
    );

    console.log(`\nCash returns missing from the customer statement: ${rows.length}`);
    let total = 0;
    for (const r of rows) {
      total += Number(r.total_amount);
      console.log(`  ${r.return_date} · ${r.return_number} · ${Number(r.total_amount).toFixed(2)} · ${r.customer_code ?? ''} ${r.customer_name ?? ''}`);
    }
    if (rows.length) console.log(`Total: ${total.toFixed(2)} — added as credit AND debit, so no balance changes.`);

    if (!apply) {
      console.log(rows.length ? '\nDRY RUN — nothing changed. Re-run with --apply --confirm=<DB_DATABASE> to apply.' : '\nNothing to fix.');
      return;
    }
    if (!rows.length) {
      console.log('\nNothing to fix.');
      return;
    }

    await ds.transaction(async (m) => {
      await m.query(
        `CREATE TABLE IF NOT EXISTS \`${BACKUP}\` (
           id int NOT NULL AUTO_INCREMENT PRIMARY KEY,
           transaction_id varchar(36) NOT NULL,
           sales_return_id varchar(36) NOT NULL,
           fixed_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
           reverted_at timestamp NULL
         )`,
      );
      const repo = m.getRepository(CustomerTransaction);
      for (const r of rows) {
        const amount = Number(r.total_amount);
        const base = {
          customerId: r.customer_id,
          transactionDate: r.return_date,
          sourceType: JournalSourceType.SALES_RETURN,
          sourceId: r.id,
          sourceNumber: r.return_number,
          createdBy: null,
        };
        const saved = await repo.save([
          repo.create({ ...base, type: CustomerTransactionType.SALES_RETURN, debit: 0, credit: amount, description: `مردود مبيعات نقدي ${r.return_number}` }),
          repo.create({ ...base, type: CustomerTransactionType.PAYMENT, debit: amount, credit: 0, description: `رد قيمة مردود نقدي ${r.return_number}` }),
        ]);
        for (const t of saved) {
          await m.query(`INSERT INTO \`${BACKUP}\` (transaction_id, sales_return_id) VALUES (?, ?)`, [t.id, r.id]);
        }
      }
      console.log(`\nAPPLIED: ${rows.length} return(s), ${rows.length * 2} statement row(s). Ids kept in \`${BACKUP}\`.`);
    });
  } finally {
    await app.close();
  }
}

async function runRevert(ds: DataSource): Promise<void> {
  const [exists]: unknown[] = await ds.query(`SHOW TABLES LIKE '${BACKUP}'`);
  if (!exists) {
    console.log('Nothing to revert (no backup table).');
    return;
  }
  const rows: { id: number; transaction_id: string }[] = await ds.query(
    `SELECT id, transaction_id FROM \`${BACKUP}\` WHERE reverted_at IS NULL ORDER BY id DESC`,
  );
  if (!rows.length) {
    console.log('Nothing to revert.');
    return;
  }
  await ds.transaction(async (m) => {
    for (const r of rows) {
      await m.query('DELETE FROM customer_transactions WHERE id = ?', [r.transaction_id]);
      await m.query(`UPDATE \`${BACKUP}\` SET reverted_at = CURRENT_TIMESTAMP WHERE id = ?`, [r.id]);
    }
  });
  console.log(`REVERTED: ${rows.length} statement row(s) removed.`);
}

main().catch((e) => {
  console.error('FAILED (nothing changed — transaction rolled back):', e instanceof Error ? e.message : e);
  process.exit(1);
});
