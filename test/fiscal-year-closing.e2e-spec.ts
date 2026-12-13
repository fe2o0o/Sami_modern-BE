import { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { FiscalYearService } from '../src/modules/fiscal-year/fiscal-year.service';
import { FiscalYear } from '../src/modules/fiscal-year/entities/fiscal-year.entity';
import { AccountingPeriod } from '../src/modules/accounting-period/entities/accounting-period.entity';
import { AccountingSetting } from '../src/modules/accounting-setting/entities/accounting-setting.entity';
import { JournalEntryService } from '../src/modules/journal-entry/journal-entry.service';
import { FinancialStatementsService } from '../src/modules/accounting-report/financial-statements.service';
import { TrialBalanceService } from '../src/modules/accounting-report/trial-balance.service';

/**
 * WRITES to the database in .env (run on a dev copy only):
 *   FY_CLOSING_DB_TEST=1 npm run test:e2e -- fiscal-year-closing
 * C1 year-end closing, on a dedicated test year (2001, code E2E-FY-CLOSE, reused
 * by later runs): revenue / expenses are closed per branch into retained earnings;
 * the year's own income statement still shows its result; the year's revenue and
 * expense balances are zero afterwards (so the next year starts clean); posting
 * into the closed year is refused; reopening reverses the closing entry.
 * The test year is left OPEN; the retained-earnings setting is restored.
 */
const enabled = process.env.FY_CLOSING_DB_TEST === '1';
const near = (a: number, b: number) => expect(Math.abs(a - b)).toBeLessThan(0.01);
const FROM = '2001-01-01';
const TO = '2001-12-31';

(enabled ? describe : describe.skip)('fiscal year closing ↔ database (writes)', () => {
  let app: INestApplicationContext;
  let ds: DataSource;
  let previousRe: string | null | undefined;

  beforeAll(async () => {
    app = await NestFactory.createApplicationContext(AppModule, { logger: false });
    ds = app.get(DataSource);
  }, 120000);

  afterAll(async () => {
    if (ds && previousRe !== undefined) {
      const settings = await ds.getRepository(AccountingSetting).findOne({ where: {} });
      if (settings) await ds.getRepository(AccountingSetting).update(settings.id, { retainedEarningsAccountId: previousRe });
    }
    await app?.close();
  });

  const account = async (where: string): Promise<{ id: string }> => {
    const [a] = await ds.query(`SELECT id FROM chart_of_accounts WHERE ${where} AND allow_posting = 1 AND is_active = 1 AND is_header = 0 AND deleted_at IS NULL ORDER BY account_code LIMIT 1`);
    expect(a).toBeDefined();
    return a;
  };
  /** Σdebit − Σcredit of posted lines of revenue/expense accounts in the test year (closing entries included). */
  const yearResultBalance = async () => {
    const [r] = await ds.query(
      `SELECT COALESCE(SUM(l.debit - l.credit), 0) net FROM journal_entry_lines l
         JOIN journal_entries je ON je.id = l.journal_entry_id AND je.is_posted = 1
         JOIN chart_of_accounts a ON a.id = l.account_id AND a.account_type IN ('revenue','expense')
        WHERE je.entry_date BETWEEN ? AND ?`,
      [FROM, TO],
    );
    return Number(r.net);
  };

  it('closes revenue/expense into retained earnings and reverses on reopen', async () => {
    const [admin]: { id: string; role_id: string }[] = await ds.query("SELECT u.id, u.role_id FROM users u JOIN roles r ON r.id = u.role_id WHERE r.code = 'ADMIN' AND u.deleted_at IS NULL LIMIT 1");
    const [branch]: { id: string }[] = await ds.query('SELECT id FROM branches WHERE is_active = 1 AND deleted_at IS NULL LIMIT 1');
    const revenue = await account("account_type = 'revenue'");
    const expense = await account("account_type = 'expense'");
    const capital = await account("account_type = 'equity' AND account_sub_type = 'capital'");
    const re = await account("account_type = 'equity' AND account_sub_type = 'retained_earnings'");

    // Retained-earnings setting (restored after the test).
    const settingsRepo = ds.getRepository(AccountingSetting);
    const settings = (await settingsRepo.findOne({ where: {} }))!;
    previousRe = settings.retainedEarningsAccountId;

    // The test year (reused across runs), open with open periods.
    const fyRepo = ds.getRepository(FiscalYear);
    const fiscalYears = app.get(FiscalYearService);
    let fy = await fyRepo.findOne({ where: { code: 'E2E-FY-CLOSE' } });
    if (!fy) {
      const created = await fiscalYears.create({ name: 'سنة e2e إقفال', code: 'E2E-FY-CLOSE', startDate: FROM, endDate: TO, generateAccountingPeriods: true } as never, admin.id);
      fy = (await fyRepo.findOne({ where: { id: created.id } }))!;
    }
    if (fy.isClosed) await fiscalYears.reopen(fy.id, admin.role_id, admin.id);
    const periods = ds.getRepository(AccountingPeriod);
    await periods.update({ fiscalYearId: fy.id }, { isClosed: false });
    const june = (await periods
      .createQueryBuilder('p')
      .where('p.fiscalYearId = :id AND p.startDate <= :d AND p.endDate >= :d', { id: fy.id, d: '2001-06-15' })
      .getOne())!;

    // Revenue 1000 (branch) + 200 (no branch), expense 450 (branch), balanced on capital (550 + 200).
    const journal = app.get(JournalEntryService);
    await ds.transaction((m) =>
      journal.createSystemJournalEntry(
        {
          sourceType: 'manual',
          entryDate: '2001-06-15',
          fiscalYearId: fy.id,
          accountingPeriodId: june.id,
          description: 'e2e year closing',
          lines: [
            { accountId: capital.id, debit: 550, credit: 0, branchId: branch.id },
            { accountId: revenue.id, debit: 0, credit: 1000, branchId: branch.id },
            { accountId: expense.id, debit: 450, credit: 0, branchId: branch.id },
            { accountId: capital.id, debit: 200, credit: 0, branchId: null },
            { accountId: revenue.id, debit: 0, credit: 200, branchId: null },
          ],
          actorId: admin.id,
        },
        m,
      ),
    );

    // Open periods → refused; no retained-earnings account → refused.
    await settingsRepo.update(settings.id, { retainedEarningsAccountId: null });
    let preview = await fiscalYears.closingPreview(fy.id);
    expect(preview.problems.some((p) => /الفترات/.test(p))).toBe(true);
    expect(preview.problems.some((p) => /الأرباح المرحّلة/.test(p))).toBe(true);
    await periods.update({ fiscalYearId: fy.id }, { isClosed: true });
    await expect(fiscalYears.close(fy.id, admin.id)).rejects.toThrow(/الأرباح المرحّلة/);

    await settingsRepo.update(settings.id, { retainedEarningsAccountId: re.id });
    preview = await fiscalYears.closingPreview(fy.id);
    expect(preview.problems).toEqual([]);
    const yearNet = await yearResultBalance();
    near(preview.netIncome, -yearNet);
    expect(preview.revenue).toBeGreaterThanOrEqual(1200 - 0.01);

    // Close → one closing entry; the year's revenue/expense balances are zero.
    const closed = await fiscalYears.close(fy.id, admin.id);
    expect(closed.isClosed).toBe(true);
    expect(closed.closingJournalEntryId).toBeTruthy();
    near(await yearResultBalance(), 0);
    const reLines: { branch_id: string | null; net: string }[] = await ds.query(
      'SELECT branch_id, SUM(credit - debit) net FROM journal_entry_lines WHERE journal_entry_id = ? AND account_id = ? GROUP BY branch_id',
      [closed.closingJournalEntryId, re.id],
    );
    near(reLines.reduce((s, r) => s + Number(r.net), 0), preview.netIncome);
    expect(reLines.length).toBe(preview.branches.length);

    // The closed year's income statement still shows its own result.
    const reports = app.get(FinancialStatementsService);
    const income = await reports.incomeStatement({ fiscalYearId: fy.id, fromDate: FROM, toDate: TO } as never, null);
    near(income.netProfit, preview.netIncome);
    // Balance sheet at year end: no unclosed result; it sits in retained earnings.
    const sheet = await reports.balanceSheet({ fiscalYearId: fy.id, toDate: TO } as never, null);
    near(sheet.netIncome, 0);
    expect(sheet.isBalanced).toBe(true);
    // Trial balance of the closed year: pre-closing movement, still balanced.
    const tb = await app.get(TrialBalanceService).generate({ fiscalYearId: fy.id, fromDate: FROM, toDate: TO } as never, null);
    expect(tb.totals.isBalanced).toBe(true);
    const revRow = tb.accounts.find((a) => a.accountId === revenue.id)!;
    expect(revRow.periodCredit).toBeGreaterThanOrEqual(1200 - 0.01);

    // Nothing posts into the closed year.
    await expect(
      ds.transaction((m) =>
        journal.createSystemJournalEntry(
          { sourceType: 'manual', entryDate: '2001-06-15', fiscalYearId: fy.id, accountingPeriodId: june.id, description: 'e2e', lines: [{ accountId: capital.id, debit: 1, credit: 0 }, { accountId: revenue.id, debit: 0, credit: 1 }] },
          m,
        ),
      ),
    ).rejects.toThrow(/مغلقة/);

    // Reopen → closing entry reversed, the year's result is back.
    const reopened = await fiscalYears.reopen(fy.id, admin.role_id, admin.id);
    expect(reopened.isClosed).toBe(false);
    expect(reopened.closingJournalEntryId).toBeNull();
    near(await yearResultBalance(), yearNet);
    const [orig]: { status: string; reversal_journal_entry_id: string | null }[] = await ds.query(
      'SELECT status, reversal_journal_entry_id FROM journal_entries WHERE id = ?',
      [closed.closingJournalEntryId],
    );
    expect(orig.status).toBe('reversed');
    expect(orig.reversal_journal_entry_id).toBeTruthy();
    // Still out of the period result after the reversal.
    const income2 = await reports.incomeStatement({ fiscalYearId: fy.id, fromDate: FROM, toDate: TO } as never, null);
    near(income2.netProfit, preview.netIncome);
  }, 120000);
});
