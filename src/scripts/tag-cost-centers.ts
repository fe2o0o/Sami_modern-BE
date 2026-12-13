/**
 * ONE-OFF (cost centers, phase 4) — give journal lines posted BEFORE cost centers
 * existed the center today's rules would give them:
 *   1. entries of documents and manual entries: the same engine the system posts
 *      with (`applyCostCenters`) — the branch's sales center (sales invoices,
 *      deliveries, returns), the internal / external manufacturing center, the
 *      warehouse's center (stock adjustments), the employee's / department's
 *      center, else the account's default center. Manual entries only get the
 *      account's default center;
 *   2. stage-wage entries: the stage's workshop center on the line loading the
 *      wage onto the product (as `bookWage` does now);
 *   3. reversal entries: the center of the line they reverse (paired by line
 *      number + account + swapped amounts), as reversals copy it now.
 *
 * Only EMPTY centers are filled — nothing is overwritten, no amount or account
 * changes, so every balance and statement stays the same. Year-end closing and
 * allocation entries are left alone. What no rule can place stays «غير موزّع».
 * Link the branches / warehouses / employees / stages in «مراكز التكلفة ← الربط»
 * BEFORE running it, or there is little to fill.
 *
 * SAFE BY DEFAULT — dry run prints the plan and changes nothing.
 *   Dry run:  node dist/scripts/tag-cost-centers.js
 *   Apply:    node dist/scripts/tag-cost-centers.js --apply --confirm=<DB_DATABASE>
 *   Undo:     node dist/scripts/tag-cost-centers.js --revert --confirm=<DB_DATABASE>
 * Every filled line is kept in `tag_cost_centers_backup` so --revert can empty it
 * again. Each run is ONE transaction (all or nothing). Take a backup first:
 *   mysqldump --no-tablespaces -u <user> -p <DB_DATABASE> > backup-before-cost-centers.sql
 */
import { NestFactory } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { AppModule } from '../app.module';
import { applyCostCenters } from '../modules/cost-center/cost-center.rules';

const BACKUP = 'tag_cost_centers_backup';
const SKIPPED_SOURCES = ['fiscal_year_closing', 'cost_allocation'];

interface Line {
  id: string;
  journal_entry_id: string;
  line_number: number;
  account_id: string;
  debit: number;
  credit: number;
  branch_id: string | null;
  employee_id: string | null;
  product_id: string | null;
  cost_center_id: string | null;
  pnl: boolean;
}

interface Entry {
  id: string;
  entry_number: string | null;
  source_type: string;
  source_id: string | null;
  branch_id: string | null;
  reversal_of: string | null;
}

type Step = 'rules' | 'stage' | 'reversal';
interface Change {
  step: Step;
  entry: Entry;
  line: Line;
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

    const { changes, centerNames, remaining } = await plan(ds);
    const show = (title: string, list: Change[]) => {
      console.log(`\n${title}: ${list.length}`);
      for (const c of list.slice(0, 40)) {
        console.log(
          `  ${c.entry.entry_number ?? c.entry.id} (${c.entry.source_type}) · سطر ${c.line.line_number} ← ${centerNames.get(c.value) ?? c.value}`,
        );
      }
      if (list.length > 40) console.log(`  … و ${list.length - 40} أخرى`);
    };
    show(
      '1) Lines ← document / account rules',
      changes.filter((c) => c.step === 'rules'),
    );
    show(
      '2) Stage-wage lines ← stage center',
      changes.filter((c) => c.step === 'stage'),
    );
    show(
      '3) Reversal lines ← center of the reversed line',
      changes.filter((c) => c.step === 'reversal'),
    );

    const bySource = new Map<string, { tagged: number; left: number }>();
    for (const c of changes) {
      const s = bySource.get(c.entry.source_type) ?? { tagged: 0, left: 0 };
      if (c.line.pnl) s.tagged += 1;
      bySource.set(c.entry.source_type, s);
    }
    for (const [type, n] of remaining) {
      const s = bySource.get(type) ?? { tagged: 0, left: 0 };
      s.left = n;
      bySource.set(type, s);
    }
    console.log(
      '\nRevenue / expense lines by source — tagged now · still without a center:',
    );
    for (const [type, s] of [...bySource.entries()].sort()) {
      console.log(
        `  ${type.padEnd(28)} ${String(s.tagged).padStart(6)} · ${s.left}`,
      );
    }

    if (!changes.length) {
      console.log('\nNothing to tag.');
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
           new_value varchar(36) NOT NULL,
           step varchar(20) NOT NULL,
           fixed_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
           reverted_at timestamp NULL
         )`,
      );
      for (const c of changes) {
        await m.query(
          `INSERT INTO \`${BACKUP}\` (line_id, new_value, step) VALUES (?, ?, ?)`,
          [c.line.id, c.value, c.step],
        );
        // Fill only while still empty (never overwrite).
        await m.query(
          'UPDATE journal_entry_lines SET cost_center_id = ? WHERE id = ? AND cost_center_id IS NULL',
          [c.value, c.line.id],
        );
      }
    });
    console.log(
      `\nAPPLIED: ${changes.length} line(s) tagged. Backup rows in \`${BACKUP}\`.`,
    );
  } finally {
    await app.close();
  }
}

async function plan(ds: DataSource): Promise<{
  changes: Change[];
  centerNames: Map<string, string>;
  remaining: Map<string, number>;
}> {
  const skip = SKIPPED_SOURCES.map(() => '?').join(',');
  const entries: Entry[] = await ds.query(
    `SELECT id, entry_number, source_type, source_id, branch_id, reversal_of_journal_entry_id reversal_of
       FROM journal_entries
      WHERE deleted_at IS NULL AND status IN ('posted','reversed') AND source_type NOT IN (${skip})`,
    SKIPPED_SOURCES,
  );
  const entryById = new Map(entries.map((e) => [e.id, e]));
  const rawLines: (Omit<Line, 'pnl'> & { account_type: string })[] =
    await ds.query(
      `SELECT l.id, l.journal_entry_id, l.line_number, l.account_id, l.debit, l.credit,
            l.branch_id, l.employee_id, l.product_id, l.cost_center_id, a.account_type
       FROM journal_entry_lines l
       JOIN journal_entries je ON je.id = l.journal_entry_id
       JOIN chart_of_accounts a ON a.id = l.account_id
      WHERE je.deleted_at IS NULL AND je.status IN ('posted','reversed') AND je.source_type NOT IN (${skip})`,
      SKIPPED_SOURCES,
    );
  const linesByEntry = new Map<string, Line[]>();
  for (const r of rawLines) {
    const l: Line = {
      ...r,
      debit: Number(r.debit) || 0,
      credit: Number(r.credit) || 0,
      line_number: Number(r.line_number),
      pnl: r.account_type === 'revenue' || r.account_type === 'expense',
    };
    const list = linesByEntry.get(l.journal_entry_id) ?? [];
    list.push(l);
    linesByEntry.set(l.journal_entry_id, list);
  }

  const changes: Change[] = [];
  const fill = (
    step: Step,
    entry: Entry,
    line: Line,
    value: string | null | undefined,
  ) => {
    if (!value || line.cost_center_id) return;
    line.cost_center_id = value; // later steps (reversals) see it
    changes.push({ step, entry, line, value });
  };

  // 2 first: stage-wage entries — the stage's workshop center on the product line.
  const wages: {
    je: string;
    center: string | null;
    usable: number | string | null;
  }[] = await ds.query(
    `SELECT mos.wage_journal_entry_id je, ms.cost_center_id center,
              (cc.is_active = 1 AND cc.is_header = 0) usable
         FROM manufacturing_order_stages mos
         JOIN manufacturing_stages ms ON ms.id = mos.stage_id
         LEFT JOIN cost_centers cc ON cc.id = ms.cost_center_id AND cc.deleted_at IS NULL
        WHERE mos.wage_journal_entry_id IS NOT NULL AND ms.cost_center_id IS NOT NULL`,
  );
  for (const w of wages) {
    const entry = entryById.get(w.je);
    const lines = linesByEntry.get(w.je);
    if (!entry || !lines || Number(w.usable) !== 1) continue;
    const loaded = lines.find((l) => !l.pnl && l.product_id && l.debit > 0);
    if (loaded) fill('stage', entry, loaded, w.center);
  }

  // 1) Everything else that is not a reversal — the live engine, empty lines only.
  for (const entry of entries) {
    if (entry.reversal_of) continue;
    const lines = linesByEntry.get(entry.id) ?? [];
    const manual = entry.source_type === 'manual';
    const open = lines.filter(
      (l) =>
        !l.cost_center_id &&
        (l.pnl || (entry.source_type === 'manufacturing' && l.product_id)),
    );
    if (!open.length) continue;
    const tagged = await applyCostCenters(
      open.map((l) => ({
        accountId: l.account_id,
        costCenterId: null,
        branchId: l.branch_id,
        employeeId: l.employee_id,
        productId: l.product_id,
      })),
      ds.manager,
      {
        manual,
        sourceType: entry.source_type,
        sourceId: entry.source_id,
        branchId: entry.branch_id,
        enforceRequired: false,
      },
    );
    open.forEach((l, i) => fill('rules', entry, l, tagged[i].costCenterId));
  }

  // 3) Reversals — the center of the line they reverse.
  for (const entry of entries) {
    if (!entry.reversal_of) continue;
    const rev = linesByEntry.get(entry.id);
    const orig = linesByEntry.get(entry.reversal_of);
    if (!rev || !orig) continue;
    const origByNo = new Map(orig.map((l) => [l.line_number, l]));
    for (const r of rev) {
      const o = origByNo.get(r.line_number);
      if (
        !o ||
        o.account_id !== r.account_id ||
        !near(o.debit, r.credit) ||
        !near(o.credit, r.debit)
      )
        continue;
      fill('reversal', entry, r, o.cost_center_id);
    }
  }

  const remaining = new Map<string, number>();
  for (const entry of entries) {
    for (const l of linesByEntry.get(entry.id) ?? []) {
      if (l.pnl && !l.cost_center_id)
        remaining.set(
          entry.source_type,
          (remaining.get(entry.source_type) ?? 0) + 1,
        );
    }
  }
  const centers: { id: string; code: string; name: string }[] = await ds.query(
    'SELECT id, code, name FROM cost_centers',
  );
  const centerNames = new Map(
    centers.map((c) => [c.id, `${c.code} ${c.name}`]),
  );
  return { changes, centerNames, remaining };
}

async function runRevert(ds: DataSource): Promise<void> {
  const [exists]: unknown[] = await ds.query(`SHOW TABLES LIKE '${BACKUP}'`);
  if (!exists) {
    console.log('Nothing to revert (no backup table).');
    return;
  }
  const rows: { id: number; line_id: string; new_value: string }[] =
    await ds.query(
      `SELECT id, line_id, new_value FROM \`${BACKUP}\` WHERE reverted_at IS NULL ORDER BY id DESC`,
    );
  if (!rows.length) {
    console.log('Nothing to revert.');
    return;
  }
  await ds.transaction(async (m) => {
    for (const r of rows) {
      await m.query(
        'UPDATE journal_entry_lines SET cost_center_id = NULL WHERE id = ? AND cost_center_id = ?',
        [r.line_id, r.new_value],
      );
      await m.query(
        `UPDATE \`${BACKUP}\` SET reverted_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [r.id],
      );
    }
  });
  console.log(`REVERTED: ${rows.length} line(s).`);
}

main().catch((e) => {
  console.error(
    'FAILED (nothing changed — transaction rolled back):',
    e instanceof Error ? e.message : e,
  );
  process.exit(1);
});
