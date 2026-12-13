/**
 * ONE-OFF FIX (H1 / M4) — journal lines posted before the line dimensions were
 * written by the system documents:
 *   1. cash lines: the treasury / bank the money moved through (H1). Taken from
 *      the treasury / bank movement linked to the same journal entry — the line on
 *      that cashbook's GL account, same side, same amount, with no cashbook yet;
 *   2. voucher control lines: the customer / supplier (M4) — receipt / payment
 *      vouchers and «تحويل مباشر» (supplier-control ← counterparty, customer-control
 *      ← party);
 *   3. reversal entries of documents: every dimension of the line they reverse
 *      (customer, supplier, employee, treasury, bank, warehouse, product), paired
 *      by line number + account + swapped amounts.
 *
 * Only EMPTY columns are filled — nothing is overwritten, no amount or account
 * changes, so balances and statements stay exactly the same; the lines only gain
 * the dimension they were missing. Manual journal entries are left alone (they
 * already carry what the user picked).
 *
 * SAFE BY DEFAULT — dry run prints the plan and changes nothing.
 *   Dry run:  node dist/scripts/fix-journal-line-dims.js
 *   Apply:    node dist/scripts/fix-journal-line-dims.js --apply --confirm=<DB_DATABASE>
 *   Undo:     node dist/scripts/fix-journal-line-dims.js --revert --confirm=<DB_DATABASE>
 * Every filled column is kept in `fix_journal_line_dims_backup` so --revert can
 * empty it again. Each run is ONE transaction (all or nothing). Take a backup first:
 *   mysqldump --no-tablespaces -u <user> -p <DB_DATABASE> > backup-before-line-dims.sql
 */
import { NestFactory } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { AppModule } from '../app.module';

const BACKUP = 'fix_journal_line_dims_backup';
const DIMS = [
  'customer_id',
  'supplier_id',
  'employee_id',
  'treasury_id',
  'bank_account_id',
  'warehouse_id',
  'product_id',
] as const;
type Dim = (typeof DIMS)[number];

interface Line {
  id: string;
  journal_entry_id: string;
  line_number: number;
  account_id: string;
  debit: number;
  credit: number;
  customer_id: string | null;
  supplier_id: string | null;
  employee_id: string | null;
  treasury_id: string | null;
  bank_account_id: string | null;
  warehouse_id: string | null;
  product_id: string | null;
}

interface Change {
  step: 'cash' | 'party' | 'reversal';
  line: Line;
  column: Dim;
  value: string;
}

const near = (a: number, b: number) => Math.abs(a - b) < 0.005;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const revert = args.includes('--revert');
  const confirm = args.find((a) => a.startsWith('--confirm='))?.split('=')[1];

  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });
  try {
    const ds = app.get(DataSource);
    const dbName = String(ds.options.database ?? '');
    const mode = revert ? 'REVERT' : apply ? 'APPLY' : 'DRY RUN';
    console.log(`DB: ${dbName} · mode: ${mode}`);
    if ((apply || revert) && confirm !== dbName) {
      console.error(
        `Refusing to ${revert ? 'revert' : 'apply'}: pass --confirm=${dbName} to confirm the target database.`,
      );
      process.exitCode = 1;
      return;
    }
    if (revert) {
      await runRevert(ds);
      return;
    }

    const { changes, entryNumbers } = await plan(ds);
    const by = (s: Change['step']) => changes.filter((c) => c.step === s);
    const show = (title: string, list: Change[]) => {
      console.log(`\n${title}: ${list.length}`);
      for (const c of list.slice(0, 40)) {
        console.log(
          `  ${entryNumbers.get(c.line.journal_entry_id) ?? c.line.journal_entry_id} · سطر ${c.line.line_number} · ${c.column} ← ${c.value}`,
        );
      }
      if (list.length > 40) console.log(`  … و ${list.length - 40} أخرى`);
    };
    show('1) Cash lines ← treasury / bank', by('cash'));
    show('2) Voucher control lines ← customer / supplier', by('party'));
    show('3) Reversal lines ← dimensions of the reversed line', by('reversal'));

    if (!changes.length) {
      console.log('\nNothing to fix.');
      return;
    }
    if (!apply) {
      console.log(
        '\nDRY RUN — nothing changed. Re-run with --apply --confirm=<DB_DATABASE> to apply.',
      );
      return;
    }

    await ds.transaction(async (m) => {
      await m.query(
        `CREATE TABLE IF NOT EXISTS \`${BACKUP}\` (
           id int NOT NULL AUTO_INCREMENT PRIMARY KEY,
           line_id varchar(36) NOT NULL,
           column_name varchar(30) NOT NULL,
           new_value varchar(36) NOT NULL,
           step varchar(20) NOT NULL,
           fixed_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
           reverted_at timestamp NULL
         )`,
      );
      for (const c of changes) {
        await m.query(
          `INSERT INTO \`${BACKUP}\` (line_id, column_name, new_value, step) VALUES (?, ?, ?, ?)`,
          [c.line.id, c.column, c.value, c.step],
        );
        // Fill only while still empty (never overwrite).
        await m.query(
          `UPDATE journal_entry_lines SET \`${c.column}\` = ? WHERE id = ? AND \`${c.column}\` IS NULL`,
          [c.value, c.line.id],
        );
      }
    });
    console.log(
      `\nAPPLIED: ${changes.length} column(s) filled. Backup rows in \`${BACKUP}\`.`,
    );
  } finally {
    await app.close();
  }
}

/** Every change, computed in memory in order (later steps see earlier fills). */
async function plan(
  ds: DataSource,
): Promise<{ changes: Change[]; entryNumbers: Map<string, string> }> {
  const entries: {
    id: string;
    entry_number: string | null;
    reversal_of: string | null;
  }[] = await ds.query(
    `SELECT id, entry_number, reversal_of_journal_entry_id reversal_of FROM journal_entries
      WHERE deleted_at IS NULL AND source_type <> 'manual' AND status IN ('posted','reversed')`,
  );
  const entryNumbers = new Map(
    entries.map((e) => [e.id, e.entry_number ?? e.id]),
  );
  const rawLines: Line[] = await ds.query(
    `SELECT l.id, l.journal_entry_id, l.line_number, l.account_id, l.debit, l.credit,
            l.customer_id, l.supplier_id, l.employee_id, l.treasury_id, l.bank_account_id, l.warehouse_id, l.product_id
       FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id
      WHERE je.deleted_at IS NULL AND je.source_type <> 'manual' AND je.status IN ('posted','reversed')`,
  );
  const linesByEntry = new Map<string, Line[]>();
  for (const l of rawLines) {
    l.debit = Number(l.debit) || 0;
    l.credit = Number(l.credit) || 0;
    l.line_number = Number(l.line_number);
    const list = linesByEntry.get(l.journal_entry_id) ?? [];
    list.push(l);
    linesByEntry.set(l.journal_entry_id, list);
  }

  const changes: Change[] = [];
  const fill = (
    step: Change['step'],
    line: Line,
    column: Dim,
    value: string | null | undefined,
  ) => {
    if (!value || line[column]) return;
    line[column] = value; // later steps see it
    changes.push({ step, line, column, value });
  };

  // 1) Cash lines — from the treasury / bank movements linked to each entry.
  const moves: {
    journal_entry_id: string;
    box_id: string;
    kind: 'treasury' | 'bank';
    account_id: string;
    debit: string;
    credit: string;
  }[] = await ds.query(
    `SELECT tt.journal_entry_id, tt.treasury_id box_id, 'treasury' kind, t.account_id, tt.debit, tt.credit
       FROM treasury_transactions tt JOIN treasuries t ON t.id = tt.treasury_id
      WHERE tt.deleted_at IS NULL AND tt.journal_entry_id IS NOT NULL
     UNION ALL
     SELECT bt.journal_entry_id, bt.bank_account_id box_id, 'bank' kind, b.account_id, bt.debit, bt.credit
       FROM bank_transactions bt JOIN bank_accounts b ON b.id = bt.bank_account_id
      WHERE bt.deleted_at IS NULL AND bt.journal_entry_id IS NOT NULL`,
  );
  for (const mv of moves) {
    const lines = linesByEntry.get(mv.journal_entry_id);
    if (!lines) continue; // manual entry, or not posted
    const moneyIn = Number(mv.debit) > 0;
    const amount = moneyIn ? Number(mv.debit) : Number(mv.credit);
    if (!(amount > 0)) continue;
    const onSide = (l: Line) =>
      l.account_id === mv.account_id &&
      near(moneyIn ? l.debit : l.credit, amount);
    const col: Dim = mv.kind === 'treasury' ? 'treasury_id' : 'bank_account_id';
    if (lines.some((l) => onSide(l) && l[col] === mv.box_id)) continue; // already there
    const line = lines.find(
      (l) => onSide(l) && !l.treasury_id && !l.bank_account_id,
    );
    if (line) fill('cash', line, col, mv.box_id);
  }

  // 2) Voucher control lines — the party (and the counterparty of a direct transfer).
  const [settings]: { cust: string | null; supp: string | null }[] =
    await ds.query(
      'SELECT customer_control_account_id cust, supplier_control_account_id supp FROM accounting_settings LIMIT 1',
    );
  const vouchers: {
    journal_entry_id: string | null;
    reversal_journal_entry_id: string | null;
    party_type: string;
    party_id: string | null;
    counterparty_id: string | null;
    payment_method: string;
  }[] = await ds.query(
    `SELECT journal_entry_id, reversal_journal_entry_id, party_type, party_id, counterparty_id, payment_method
       FROM vouchers WHERE deleted_at IS NULL AND status IN ('posted','reversed') AND party_type IN ('customer','supplier')`,
  );
  for (const v of vouchers) {
    for (const jeId of [v.journal_entry_id, v.reversal_journal_entry_id]) {
      const lines = jeId ? linesByEntry.get(jeId) : undefined;
      if (!lines) continue;
      for (const l of lines) {
        if (l.treasury_id || l.bank_account_id) continue;
        if (v.payment_method === 'direct') {
          if (settings?.cust && l.account_id === settings.cust)
            fill('party', l, 'customer_id', v.party_id);
          else if (settings?.supp && l.account_id === settings.supp)
            fill('party', l, 'supplier_id', v.counterparty_id);
        } else if (
          v.party_type === 'customer' &&
          settings?.cust &&
          l.account_id === settings.cust
        ) {
          fill('party', l, 'customer_id', v.party_id);
        } else if (
          v.party_type === 'supplier' &&
          settings?.supp &&
          l.account_id === settings.supp
        ) {
          fill('party', l, 'supplier_id', v.party_id);
        }
      }
    }
  }

  // 3) Reversal entries — the dimensions of the line each one reverses.
  for (const e of entries) {
    if (!e.reversal_of) continue;
    const rev = linesByEntry.get(e.id);
    const orig = linesByEntry.get(e.reversal_of);
    if (!rev || !orig) continue;
    const origByNo = new Map(orig.map((l) => [l.line_number, l]));
    for (const r of rev) {
      const o = origByNo.get(r.line_number);
      // Same line only: same account, amounts swapped.
      if (
        !o ||
        o.account_id !== r.account_id ||
        !near(o.debit, r.credit) ||
        !near(o.credit, r.debit)
      )
        continue;
      for (const d of DIMS) fill('reversal', r, d, o[d]);
    }
  }

  return { changes, entryNumbers };
}

async function runRevert(ds: DataSource): Promise<void> {
  const [exists]: unknown[] = await ds.query(`SHOW TABLES LIKE '${BACKUP}'`);
  if (!exists) {
    console.log('Nothing to revert (no backup table).');
    return;
  }
  const rows: {
    id: number;
    line_id: string;
    column_name: string;
    new_value: string;
  }[] = await ds.query(
    `SELECT id, line_id, column_name, new_value FROM \`${BACKUP}\` WHERE reverted_at IS NULL ORDER BY id DESC`,
  );
  if (!rows.length) {
    console.log('Nothing to revert.');
    return;
  }
  await ds.transaction(async (m) => {
    for (const r of rows) {
      if (!(DIMS as readonly string[]).includes(r.column_name)) continue;
      await m.query(
        `UPDATE journal_entry_lines SET \`${r.column_name}\` = NULL WHERE id = ? AND \`${r.column_name}\` = ?`,
        [r.line_id, r.new_value],
      );
      await m.query(
        `UPDATE \`${BACKUP}\` SET reverted_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [r.id],
      );
    }
  });
  console.log(`REVERTED: ${rows.length} change(s).`);
}

main().catch((e) => {
  console.error(
    'FAILED (nothing changed — transaction rolled back):',
    e instanceof Error ? e.message : e,
  );
  process.exit(1);
});
