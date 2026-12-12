/**
 * ONE-OFF FIX (C4) — cash sales / purchase invoices and returns posted before the
 * treasury fix whose cashbook movement landed in ANOTHER branch's treasury that
 * shares the same GL cash account (the old code took the first treasury found).
 *
 * The general ledger is already right (both treasuries post to the same GL account);
 * only the treasury subledger (cashbox statement / balance) is wrong. Balances are
 * derived from the movements, so moving a movement to the right treasury fixes both
 * cashboxes — no journal entry is created or changed.
 *
 * A movement is moved when ALL hold:
 *   - it belongs to a sales/purchase invoice or return (its cash leg or its reversal);
 *   - its treasury's branch ≠ the document's branch;
 *   - the document did NOT pick that treasury itself (quick sale / quick return /
 *     payment parts / purchase cashbox may legitimately use another branch's);
 *   - the document's branch has exactly ONE active treasury on the same GL account
 *     (otherwise it is listed for a manual decision and left alone).
 * The document's own treasury field (purchase invoice / return, sales return) is
 * filled with the target when empty.
 *
 * SAFE BY DEFAULT — dry run prints the plan and changes nothing.
 *   Dry run:  node dist/scripts/fix-cash-treasury-branch.js
 *   Apply:    node dist/scripts/fix-cash-treasury-branch.js --apply --confirm=<DB_DATABASE>
 *   Undo:     node dist/scripts/fix-cash-treasury-branch.js --revert --confirm=<DB_DATABASE>
 * Every change is kept in `fix_cash_treasury_backup` (old → new) so --revert can
 * restore it. Each run is ONE transaction (all or nothing). Take a backup first anyway:
 *   mysqldump --no-tablespaces -u <user> -p <DB_DATABASE> > backup-before-cash-treasury.sql
 */
import { NestFactory } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { AppModule } from '../app.module';

const BACKUP = 'fix_cash_treasury_backup';
const round2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;

/** Document table per subledger source type (+ whether it has its own treasury_id). */
const DOCS: Record<string, { table: string; number: string; hasTreasury: boolean }> = {
  sales_invoice: { table: 'sales_invoices', number: 'invoice_number', hasTreasury: false },
  sales_return: { table: 'sales_returns', number: 'return_number', hasTreasury: true },
  purchase_invoice: { table: 'purchase_invoices', number: 'invoice_number', hasTreasury: true },
  purchase_return: { table: 'purchase_returns', number: 'return_number', hasTreasury: true },
};

interface Row {
  tx_id: string;
  source_type: string;
  source_id: string;
  type: string;
  tx_date: string;
  debit: string;
  credit: string;
  treasury_id: string;
  treasury_name: string;
  treasury_branch: string;
  account_id: string;
  doc_number: string | null;
  doc_branch: string | null;
  doc_branch_name: string | null;
  doc_treasury: string | null;
  cash_splits: unknown;
}

interface Planned {
  row: Row;
  targetId: string;
  targetName: string;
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

    const rows = await loadSuspects(ds);
    const treasuries: { id: string; name: string; branch_id: string; account_id: string }[] = await ds.query(
      'SELECT id, name, branch_id, account_id FROM treasuries WHERE is_active = 1 AND deleted_at IS NULL',
    );

    const plan: Planned[] = [];
    const manual: { row: Row; reason: string }[] = [];
    for (const row of rows) {
      if (!row.doc_branch) continue; // document without a branch: nothing to compare with
      if (pickedByDocument(row)) continue;
      const own = treasuries.filter((t) => t.branch_id === row.doc_branch && t.account_id === row.account_id);
      if (own.length === 1) plan.push({ row, targetId: own[0].id, targetName: own[0].name });
      else manual.push({ row, reason: own.length ? `${own.length} خزائن في الفرع على نفس الحساب (${own.map((t) => t.name).join('، ')})` : 'لا توجد خزنة نشطة للفرع على نفس الحساب' });
    }

    const amount = (r: Row) => round2(Number(r.debit) - Number(r.credit));
    console.log(`\nMovements to move: ${plan.length}`);
    for (const p of plan) {
      const r = p.row;
      console.log(
        `  ${r.tx_date} · ${r.doc_number ?? r.source_id} (${r.source_type}/${r.type}) · ${amount(r)} · «${r.treasury_name}» → «${p.targetName}» [فرع ${r.doc_branch_name ?? ''}]`,
      );
    }
    // Net effect per treasury (what each cashbox balance changes by).
    const net = new Map<string, number>();
    for (const p of plan) {
      const a = amount(p.row);
      net.set(p.row.treasury_name, round2((net.get(p.row.treasury_name) ?? 0) - a));
      net.set(p.targetName, round2((net.get(p.targetName) ?? 0) + a));
    }
    if (net.size) {
      console.log('\nBalance change per treasury:');
      for (const [name, v] of net) console.log(`  «${name}»: ${v > 0 ? '+' : ''}${v}`);
    }
    if (manual.length) {
      console.log(`\nNeeds a manual decision (left alone): ${manual.length}`);
      for (const m of manual) {
        const r = m.row;
        console.log(`  ${r.tx_date} · ${r.doc_number ?? r.source_id} (${r.source_type}/${r.type}) · ${amount(r)} · «${r.treasury_name}» — ${m.reason}`);
      }
    }

    if (!apply) {
      console.log(plan.length ? '\nDRY RUN — nothing changed. Re-run with --apply --confirm=<DB_DATABASE> to apply.' : '\nNothing to fix.');
      return;
    }
    if (!plan.length) {
      console.log('\nNothing to fix.');
      return;
    }

    await ds.transaction(async (m) => {
      await m.query(
        `CREATE TABLE IF NOT EXISTS \`${BACKUP}\` (
           id int NOT NULL AUTO_INCREMENT PRIMARY KEY,
           kind varchar(20) NOT NULL,
           row_id varchar(36) NOT NULL,
           source_type varchar(50) NULL,
           old_treasury_id varchar(36) NULL,
           new_treasury_id varchar(36) NULL,
           fixed_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
           reverted_at timestamp NULL
         )`,
      );
      for (const p of plan) {
        await m.query(
          `INSERT INTO \`${BACKUP}\` (kind, row_id, source_type, old_treasury_id, new_treasury_id) VALUES ('movement', ?, ?, ?, ?)`,
          [p.row.tx_id, p.row.source_type, p.row.treasury_id, p.targetId],
        );
        await m.query('UPDATE treasury_transactions SET treasury_id = ? WHERE id = ?', [p.targetId, p.row.tx_id]);
      }
      // The document's own cashbox field, when it has one and it is empty.
      const docs = new Map<string, Planned>();
      for (const p of plan) if (DOCS[p.row.source_type].hasTreasury && !p.row.doc_treasury) docs.set(`${p.row.source_type}|${p.row.source_id}`, p);
      for (const p of docs.values()) {
        const table = DOCS[p.row.source_type].table;
        await m.query(
          `INSERT INTO \`${BACKUP}\` (kind, row_id, source_type, old_treasury_id, new_treasury_id) VALUES ('document', ?, ?, NULL, ?)`,
          [p.row.source_id, p.row.source_type, p.targetId],
        );
        await m.query(`UPDATE \`${table}\` SET treasury_id = ? WHERE id = ? AND treasury_id IS NULL`, [p.targetId, p.row.source_id]);
      }
      console.log(`\nAPPLIED: ${plan.length} movement(s), ${docs.size} document(s). Backup rows in \`${BACKUP}\`.`);
    });
  } finally {
    await app.close();
  }
}

/** Cash legs (and their reversals) of the four cash documents, in a treasury of another branch. */
async function loadSuspects(ds: DataSource): Promise<Row[]> {
  const parts = Object.entries(DOCS).map(
    ([source, d]) => `
      SELECT tt.id tx_id, tt.source_type, tt.source_id, tt.type, DATE_FORMAT(tt.transaction_date, '%Y-%m-%d') tx_date,
             tt.debit, tt.credit, tt.treasury_id, t.name treasury_name, t.branch_id treasury_branch, t.account_id,
             d.${d.number} doc_number, d.branch_id doc_branch, b.name doc_branch_name,
             ${d.hasTreasury ? 'd.treasury_id' : 'NULL'} doc_treasury,
             ${source === 'sales_invoice' ? 'd.cash_splits' : 'NULL'} cash_splits
        FROM treasury_transactions tt
        JOIN treasuries t ON t.id = tt.treasury_id
        JOIN ${d.table} d ON d.id = tt.source_id
        LEFT JOIN branches b ON b.id = d.branch_id
       WHERE tt.source_type = '${source}' AND tt.deleted_at IS NULL
         AND d.branch_id IS NOT NULL AND t.branch_id <> d.branch_id`,
  );
  return ds.query(`${parts.join(' UNION ALL ')} ORDER BY tx_date, doc_number`);
}

/** The document itself chose this treasury (allowed to be another branch's). */
function pickedByDocument(row: Row): boolean {
  if (row.doc_treasury) return row.doc_treasury === row.treasury_id;
  if (row.source_type === 'sales_invoice' && row.cash_splits) {
    const splits = (typeof row.cash_splits === 'string' ? JSON.parse(row.cash_splits) : row.cash_splits) as { treasuryId?: string | null }[];
    return Array.isArray(splits) && splits.some((s) => s?.treasuryId === row.treasury_id);
  }
  return false;
}

async function runRevert(ds: DataSource): Promise<void> {
  const [exists] = await ds.query(`SHOW TABLES LIKE '${BACKUP}'`);
  if (!exists) {
    console.log('Nothing to revert (no backup table).');
    return;
  }
  const rows: { id: number; kind: string; row_id: string; source_type: string; old_treasury_id: string | null; new_treasury_id: string }[] = await ds.query(
    `SELECT id, kind, row_id, source_type, old_treasury_id, new_treasury_id FROM \`${BACKUP}\` WHERE reverted_at IS NULL ORDER BY id DESC`,
  );
  if (!rows.length) {
    console.log('Nothing to revert.');
    return;
  }
  await ds.transaction(async (m) => {
    for (const r of rows) {
      if (r.kind === 'movement') {
        await m.query('UPDATE treasury_transactions SET treasury_id = ? WHERE id = ? AND treasury_id = ?', [r.old_treasury_id, r.row_id, r.new_treasury_id]);
      } else {
        await m.query(`UPDATE \`${DOCS[r.source_type].table}\` SET treasury_id = NULL WHERE id = ? AND treasury_id = ?`, [r.row_id, r.new_treasury_id]);
      }
      await m.query(`UPDATE \`${BACKUP}\` SET reverted_at = CURRENT_TIMESTAMP WHERE id = ?`, [r.id]);
    }
  });
  console.log(`REVERTED: ${rows.length} change(s).`);
}

main().catch((e) => {
  console.error('FAILED (nothing changed — transaction rolled back):', e instanceof Error ? e.message : e);
  process.exit(1);
});
