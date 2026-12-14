import { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { CostCenterService } from '../src/modules/cost-center/cost-center.service';
import { CostCenterType } from '../src/modules/cost-center/enums/cost-center.enum';
import { JournalEntryService } from '../src/modules/journal-entry/journal-entry.service';
import { VoucherService } from '../src/modules/voucher/voucher.service';
import { VoucherPostingService } from '../src/modules/voucher/voucher-posting.service';
import { GeneralLedgerService } from '../src/modules/accounting-report/general-ledger.service';
import { GeneralLedgerQueryDto } from '../src/modules/accounting-report/dto/general-ledger-query.dto';
import { businessToday } from '../src/common/utils/business-date.util';
import { CostCenterMappingService } from '../src/modules/cost-center/cost-center-mapping.service';
import { CostCenterReportService } from '../src/modules/cost-center/cost-center-report.service';
import { FinancialStatementsService } from '../src/modules/accounting-report/financial-statements.service';
import { JournalSourceType } from '../src/modules/journal-entry/enums/journal-entry.enum';
import { buildReversalLines } from '../src/modules/journal-entry/journal-entry.rules';
import { CostAllocationService } from '../src/modules/cost-center/cost-allocation.service';
import { CostCenterDashboardService } from '../src/modules/cost-center/cost-center-dashboard.service';
import {
  CostCenterDashboardQueryDto,
  CostCenterLinesQueryDto,
} from '../src/modules/cost-center/dto/cost-center-dashboard.dto';

/**
 * WRITES to the database in .env (run on a dev copy only):
 *   COST_CENTERS_DB_TEST=1 npx jest --config ./test/jest-e2e.json cost-centers
 * Cost centers phase 1: tree rules, manual journal lines (only revenue/expense,
 * leaf + active centers), the account's default center, reversal keeps the
 * center, an «account» voucher carries its center, the general ledger filters by
 * center. Uses fixed E2E codes (re-runnable); every posted entry is reversed.
 */
const enabled = process.env.COST_CENTERS_DB_TEST === '1';

(enabled ? describe : describe.skip)('cost centers ↔ database (writes)', () => {
  let app: INestApplicationContext;
  let ds: DataSource;
  const today = businessToday();
  let ctx: {
    adminId: string;
    period: { id: string; fiscal_year_id: string };
    expense: string;
    revenue: string;
    cash: string;
    treasuryId: string;
    branchId: string;
  };

  beforeAll(async () => {
    app = await NestFactory.createApplicationContext(AppModule, {
      logger: false,
    });
    ds = app.get(DataSource);
    const one = async <T>(sql: string, params: unknown[] = []): Promise<T> =>
      (await ds.query<T[]>(sql, params))[0];
    const admin = await one<{ id: string }>(
      "SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE r.code = 'ADMIN' AND u.deleted_at IS NULL LIMIT 1",
    );
    const period = await one<{ id: string; fiscal_year_id: string }>(
      'SELECT p.id, p.fiscal_year_id FROM accounting_periods p JOIN fiscal_years y ON y.id = p.fiscal_year_id WHERE p.start_date <= ? AND p.end_date >= ? AND p.is_closed = 0 AND y.is_closed = 0 LIMIT 1',
      [today, today],
    );
    const acc = (type: string) =>
      one<{ id: string }>(
        'SELECT id FROM chart_of_accounts WHERE account_type = ? AND allow_posting = 1 AND is_active = 1 AND requires_employee = 0 AND deleted_at IS NULL ORDER BY account_code LIMIT 1',
        [type],
      );
    const treasury = await one<{
      id: string;
      account_id: string;
      branch_id: string;
    }>(
      'SELECT id, account_id, branch_id FROM treasuries WHERE is_active = 1 AND deleted_at IS NULL AND branch_id IS NOT NULL LIMIT 1',
    );
    const [expense, revenue] = await Promise.all([
      acc('expense'),
      acc('revenue'),
    ]);
    expect(admin && period && expense && revenue && treasury).toBeTruthy();
    ctx = {
      adminId: admin.id,
      period,
      expense: expense.id,
      revenue: revenue.id,
      cash: treasury.account_id,
      treasuryId: treasury.id,
      branchId: treasury.branch_id,
    };
  }, 120000);

  afterAll(async () => {
    await app?.close();
  });

  /** Find-or-create a center by code (codes are fixed so the test re-runs). */
  const center = async (
    code: string,
    name: string,
    parentId: string | null = null,
  ) => {
    const svc = app.get(CostCenterService);
    const [row] = await ds.query<{ id: string }[]>(
      'SELECT id FROM cost_centers WHERE code = ? AND deleted_at IS NULL',
      [code],
    );
    if (row) return svc.update(row.id, { isActive: true }, ctx.adminId);
    return svc.create(
      { code, name, parentId, type: CostCenterType.PRODUCTION },
      ctx.adminId,
    );
  };
  const lineCenters = async (entryId: string) =>
    await ds.query<{ account_id: string; cost_center_id: string | null }[]>(
      'SELECT account_id, cost_center_id FROM journal_entry_lines WHERE journal_entry_id = ? ORDER BY line_number',
      [entryId],
    );
  const manualDraft = (lines: Record<string, unknown>[]) =>
    app.get(JournalEntryService).createManual(
      {
        entryDate: today,
        fiscalYearId: ctx.period.fiscal_year_id,
        accountingPeriodId: ctx.period.id,
        branchId: ctx.branchId,
        description: 'e2e cost center',
        lines,
      } as never,
      ctx.adminId,
    );
  const reverse = (id: string) =>
    app.get(JournalEntryService).reverse(
      id,
      {
        reason: 'e2e',
        reversalDate: today,
        accountingPeriodId: ctx.period.id,
      },
      ctx.adminId,
    );

  it('tree: a parent becomes a header; headers / inactive centers are refused on lines', async () => {
    const header = await center('E2E-CC', 'E2E إنتاج');
    const leaf = await center('E2E-CC-1', 'E2E ورشة', header.id);
    const [h] = await ds.query<{ is_header: number | string }[]>(
      'SELECT is_header FROM cost_centers WHERE id = ?',
      [header.id],
    );
    expect(Number(h.is_header)).toBe(1);
    expect(leaf.level).toBe(2);
    const options = await app.get(CostCenterService).postingCenters();
    expect(options.some((o) => o.id === leaf.id)).toBe(true);
    expect(options.some((o) => o.id === header.id)).toBe(false);

    const exp = (costCenterId: string) => [
      { accountId: ctx.expense, debit: 10, credit: 0, costCenterId },
      { accountId: ctx.cash, debit: 0, credit: 10, treasuryId: ctx.treasuryId },
    ];
    await expect(manualDraft(exp(header.id))).rejects.toThrow(/مركز رئيسي/);
    await app.get(CostCenterService).toggleActive(leaf.id, ctx.adminId);
    await expect(manualDraft(exp(leaf.id))).rejects.toThrow(/غير نشط/);
    await app.get(CostCenterService).toggleActive(leaf.id, ctx.adminId);
    // A center only on revenue / expense lines in a manual entry.
    await expect(
      manualDraft([
        { accountId: ctx.expense, debit: 10, credit: 0 },
        {
          accountId: ctx.cash,
          debit: 0,
          credit: 10,
          treasuryId: ctx.treasuryId,
          costCenterId: leaf.id,
        },
      ]),
    ).rejects.toThrow(/الإيرادات والمصروفات فقط/);
  }, 60000);

  it('manual entry: chosen center and the account default are kept on post and reversal', async () => {
    const leaf = await center('E2E-CC-1', 'E2E ورشة');
    const leaf2 = await center(
      'E2E-CC-2',
      'E2E معرض',
      (await center('E2E-CC', 'E2E إنتاج')).id,
    );
    const journals = app.get(JournalEntryService);
    const [before] = await ds.query<{ d: string | null }[]>(
      'SELECT default_cost_center_id AS d FROM chart_of_accounts WHERE id = ?',
      [ctx.revenue],
    );
    await ds.query(
      'UPDATE chart_of_accounts SET default_cost_center_id = ? WHERE id = ?',
      [leaf2.id, ctx.revenue],
    );
    try {
      const draft = await manualDraft([
        { accountId: ctx.expense, debit: 30, credit: 0, costCenterId: leaf.id },
        {
          accountId: ctx.cash,
          debit: 0,
          credit: 30,
          treasuryId: ctx.treasuryId,
        },
        {
          accountId: ctx.cash,
          debit: 20,
          credit: 0,
          treasuryId: ctx.treasuryId,
        },
        { accountId: ctx.revenue, debit: 0, credit: 20 },
      ]);
      // Default filled at save; the cash lines stay untagged.
      expect(
        (await lineCenters(draft.id)).map((l) => l.cost_center_id),
      ).toEqual([leaf.id, null, null, leaf2.id]);

      const posted = await journals.post(draft.id, ctx.adminId);
      expect(posted.status).toBe('posted');
      const detail = await journals.findOneDetailed(draft.id);
      expect(detail.lines[0].costCenterName).toBe('E2E-CC-1 - E2E ورشة');

      const reversed = await reverse(draft.id);
      const [rev] = await ds.query<{ id: string }[]>(
        'SELECT reversal_journal_entry_id AS id FROM journal_entries WHERE id = ?',
        [reversed.id],
      );
      expect((await lineCenters(rev.id)).map((l) => l.cost_center_id)).toEqual([
        leaf.id,
        null,
        null,
        leaf2.id,
      ]);

      // General ledger by center: the expense line and its reversal net to zero.
      const q = Object.assign(new GeneralLedgerQueryDto(), {
        fiscalYearId: ctx.period.fiscal_year_id,
        accountId: ctx.expense,
        costCenterId: leaf.id,
        fromDate: today,
        toDate: today,
        page: 1,
        perPage: 500,
      });
      const gl = await app.get(GeneralLedgerService).generate(q);
      const mine = gl.movements.filter(
        (m) => m.journalEntryId === draft.id || m.journalEntryId === rev.id,
      );
      expect(mine).toHaveLength(2);
      expect(gl.movements.every((m) => m.costCenterId === leaf.id)).toBe(true);
      expect(mine[0].costCenterName).toBe('E2E-CC-1 - E2E ورشة');
    } finally {
      await ds.query(
        'UPDATE chart_of_accounts SET default_cost_center_id = ? WHERE id = ?',
        [before?.d ?? null, ctx.revenue],
      );
    }
  }, 60000);

  it('account voucher: the center goes on the revenue line; refused on a non P&L account; delete blocked once used', async () => {
    const leaf = await center('E2E-CC-1', 'E2E ورشة');
    const vouchers = app.get(VoucherService);
    const base = {
      type: 'receipt',
      voucherDate: today,
      partyType: 'account',
      paymentMethod: 'treasury',
      treasuryId: ctx.treasuryId,
      amount: 15,
      fiscalYearId: ctx.period.fiscal_year_id,
      accountingPeriodId: ctx.period.id,
      branchId: ctx.branchId,
      notes: 'e2e cost center',
    };
    await expect(
      vouchers.create(
        { ...base, accountId: ctx.cash, costCenterId: leaf.id } as never,
        ctx.adminId,
      ),
    ).rejects.toThrow(/الإيرادات والمصروفات فقط/);
    const draft = await vouchers.create(
      { ...base, accountId: ctx.revenue, costCenterId: leaf.id } as never,
      ctx.adminId,
    );
    expect(draft.costCenterId).toBe(leaf.id);
    const posted = await app
      .get(VoucherPostingService)
      .post(draft.id, ctx.adminId);
    const lines = await lineCenters(posted.journalEntryId!);
    expect(
      lines.find((l) => l.account_id === ctx.revenue)?.cost_center_id,
    ).toBe(leaf.id);
    expect(
      lines.find((l) => l.account_id === ctx.cash)?.cost_center_id,
    ).toBeNull();
    await app.get(VoucherPostingService).reverse(
      draft.id,
      {
        reason: 'e2e',
        reversalDate: today,
        accountingPeriodId: ctx.period.id,
      },
      ctx.adminId,
    );

    await expect(
      app.get(CostCenterService).remove(leaf.id, ctx.adminId),
    ).rejects.toThrow(/عليه قيود/);
    const tree = await app.get(CostCenterService).tree();
    const node = tree
      .flatMap((n) => [n, ...n.children])
      .find((n) => n.id === leaf.id);
    expect(node?.lineCount).toBeGreaterThan(0);
  }, 60000);

  it('phase 2: branch / employee mappings tag system entries; reversal keeps them; require flag; mapped center cannot be deleted', async () => {
    const header = await center('E2E-CC', 'E2E إنتاج');
    const sales = await center('E2E-CC-2', 'E2E معرض', header.id);
    const people = await center('E2E-CC-3', 'E2E إدارة', header.id);
    const maps = app.get(CostCenterMappingService);
    const journals = app.get(JournalEntryService);
    const before = await maps.list();
    const employee = before.employees[0];
    const branchBefore =
      before.branches.find((b) => b.id === ctx.branchId)?.costCenterId ?? null;
    const [defaults] = await ds.query<{ r: string | null; e: string | null }[]>(
      'SELECT (SELECT default_cost_center_id FROM chart_of_accounts WHERE id = ?) AS r, (SELECT default_cost_center_id FROM chart_of_accounts WHERE id = ?) AS e',
      [ctx.revenue, ctx.expense],
    );
    await ds.query(
      'UPDATE chart_of_accounts SET default_cost_center_id = NULL WHERE id IN (?, ?)',
      [ctx.revenue, ctx.expense],
    );
    const post = (sourceType: string, lines: Record<string, unknown>[]) =>
      ds.transaction((m) =>
        journals.createSystemJournalEntry(
          {
            sourceType,
            entryDate: today,
            fiscalYearId: ctx.period.fiscal_year_id,
            accountingPeriodId: ctx.period.id,
            branchId: ctx.branchId,
            description: 'e2e cost center phase 2',
            lines: lines as never,
            actorId: ctx.adminId,
          },
          m,
        ),
      );
    try {
      await maps.set({
        kind: 'branch',
        id: ctx.branchId,
        costCenterId: sales.id,
      });
      // Sales: the revenue line takes the branch's sales center; the cash line stays untagged.
      const inv = await post(JournalSourceType.SALES_INVOICE, [
        { accountId: ctx.cash, debit: 50, credit: 0 },
        { accountId: ctx.revenue, debit: 0, credit: 50 },
      ]);
      expect((await lineCenters(inv.id)).map((l) => l.cost_center_id)).toEqual([
        null,
        sales.id,
      ]);

      // The mapping changes → the reversal still carries the original center.
      await maps.set({ kind: 'branch', id: ctx.branchId, costCenterId: null });
      const full = await journals.findWithLines(inv.id);
      const rev = await ds.transaction(async (m) => {
        const r = await journals.createSystemJournalEntry(
          {
            sourceType: JournalSourceType.SALES_INVOICE,
            entryDate: today,
            fiscalYearId: ctx.period.fiscal_year_id,
            accountingPeriodId: ctx.period.id,
            branchId: ctx.branchId,
            description: 'e2e reversal',
            lines: buildReversalLines(full!.lines, 'عكس'),
            reversalOfJournalEntryId: inv.id,
            actorId: ctx.adminId,
          },
          m,
        );
        await journals.markEntryReversed(inv.id, r.id, 'e2e', ctx.adminId, m);
        return r;
      });
      expect(
        (await lineCenters(rev.id)).map((l) => l.cost_center_id).sort(),
      ).toEqual([null, sales.id].sort());

      // Employee: an expense line carrying the employee takes the employee's center.
      if (employee) {
        await maps.set({
          kind: 'employee',
          id: employee.id,
          costCenterId: people.id,
        });
        try {
          const pay = await post(JournalSourceType.PAYROLL, [
            {
              accountId: ctx.expense,
              debit: 20,
              credit: 0,
              employeeId: employee.id,
            },
            { accountId: ctx.cash, debit: 0, credit: 20 },
          ]);
          expect((await lineCenters(pay.id))[0].cost_center_id).toBe(people.id);
          const payFull = await journals.findWithLines(pay.id);
          await ds.transaction((m) =>
            journals.createSystemJournalEntry(
              {
                sourceType: JournalSourceType.PAYROLL,
                entryDate: today,
                fiscalYearId: ctx.period.fiscal_year_id,
                accountingPeriodId: ctx.period.id,
                branchId: ctx.branchId,
                description: 'e2e reversal',
                lines: buildReversalLines(payFull!.lines, 'عكس'),
                reversalOfJournalEntryId: pay.id,
                actorId: ctx.adminId,
              },
              m,
            ),
          );
        } finally {
          await maps.set({
            kind: 'employee',
            id: employee.id,
            costCenterId: employee.costCenterId,
          });
        }
      }

      // «إلزام مركز التكلفة»: an expense line left without a center is refused.
      await maps.setRequire(true);
      try {
        await expect(
          post(JournalSourceType.PAYROLL, [
            { accountId: ctx.expense, debit: 10, credit: 0 },
            { accountId: ctx.cash, debit: 0, credit: 10 },
          ]),
        ).rejects.toThrow('يحتاج مركز تكلفة');
      } finally {
        await maps.setRequire(before.settings.requireCostCenter);
      }

      // A mapped center cannot be deleted; a header cannot be mapped.
      const unused = await center('E2E-CC-4', 'E2E بلا قيود', header.id);
      await maps.set({
        kind: 'branch',
        id: ctx.branchId,
        costCenterId: unused.id,
      });
      await expect(
        app.get(CostCenterService).remove(unused.id, ctx.adminId),
      ).rejects.toThrow('مربوط');
      await expect(
        maps.set({ kind: 'branch', id: ctx.branchId, costCenterId: header.id }),
      ).rejects.toThrow('مركز رئيسي');
    } finally {
      await maps.set({
        kind: 'branch',
        id: ctx.branchId,
        costCenterId: branchBefore,
      });
      await ds.query(
        'UPDATE chart_of_accounts SET default_cost_center_id = ? WHERE id = ?',
        [defaults.r, ctx.revenue],
      );
      await ds.query(
        'UPDATE chart_of_accounts SET default_cost_center_id = ? WHERE id = ?',
        [defaults.e, ctx.expense],
      );
    }
  }, 120000);

  it('phase 3: reports — centers total equals the income statement; unallocated and production pick up new lines', async () => {
    const header = await center('E2E-CC', 'E2E إنتاج');
    const workshop = await center('E2E-CC-1', 'E2E ورشة', header.id); // type production
    const reports = app.get(CostCenterReportService);
    const journals = app.get(JournalEntryService);
    const q = {
      fiscalYearId: ctx.period.fiscal_year_id,
      fromDate: today,
      toDate: today,
    };
    const [defaults] = await ds.query<{ e: string | null }[]>(
      'SELECT default_cost_center_id AS e FROM chart_of_accounts WHERE id = ?',
      [ctx.expense],
    );
    await ds.query(
      'UPDATE chart_of_accounts SET default_cost_center_id = NULL WHERE id = ?',
      [ctx.expense],
    );
    const amountOf = (
      r: Awaited<ReturnType<typeof reports.income>>,
      key: string,
    ) => r.rows.find((x) => x.accountId === ctx.expense)?.amounts[key] ?? 0;
    const unallocatedOf = (
      r: Awaited<ReturnType<typeof reports.unallocated>>,
    ) =>
      r.rows
        .filter((x) => x.accountId === ctx.expense && x.sourceType === 'manual')
        .reduce((s, x) => s + x.amount, 0);
    const month = today.slice(0, 7);
    const prodOf = (r: Awaited<ReturnType<typeof reports.production>>) =>
      r.rows.find((x) => x.centerId === workshop.id && x.month === month)
        ?.overheadActual ?? 0;

    const beforeIncome = await reports.income(q, null);
    const beforeUn = await reports.unallocated(q, null);
    const beforeProd = await reports.production(q, null);
    const posted: string[] = [];
    try {
      const tagged = await manualDraft([
        {
          accountId: ctx.expense,
          debit: 30,
          credit: 0,
          costCenterId: workshop.id,
        },
        {
          accountId: ctx.cash,
          debit: 0,
          credit: 30,
          treasuryId: ctx.treasuryId,
        },
      ]);
      posted.push((await journals.post(tagged.id, ctx.adminId)).id);
      const plain = await manualDraft([
        { accountId: ctx.expense, debit: 7, credit: 0 },
        {
          accountId: ctx.cash,
          debit: 0,
          credit: 7,
          treasuryId: ctx.treasuryId,
        },
      ]);
      posted.push((await journals.post(plain.id, ctx.adminId)).id);

      const income = await reports.income(q, null);
      expect(
        amountOf(income, workshop.id) - amountOf(beforeIncome, workshop.id),
      ).toBeCloseTo(30, 2);
      expect(amountOf(income, '') - amountOf(beforeIncome, '')).toBeCloseTo(
        7,
        2,
      );
      // Σ over all centers (incl. unallocated) = the income statement's net profit.
      const statement = await app
        .get(FinancialStatementsService)
        .incomeStatement(q, null);
      const net = income.rows.reduce(
        (s, r) => s + (r.section === 'revenue' ? r.total : -r.total),
        0,
      );
      expect(net).toBeCloseTo(statement.netProfit, 2);
      expect(income.centers.some((c) => c.id === header.id && c.isHeader)).toBe(
        true,
      );

      const un = await reports.unallocated(q, null);
      expect(unallocatedOf(un) - unallocatedOf(beforeUn)).toBeCloseTo(7, 2);

      const prod = await reports.production(q, null);
      expect(prodOf(prod) - prodOf(beforeProd)).toBeCloseTo(30, 2);

      const mob = await reports.makeOrBuy(q, null);
      expect(Array.isArray(mob.rows)).toBe(true);
    } finally {
      for (const id of posted) await reverse(id);
      await ds.query(
        'UPDATE chart_of_accounts SET default_cost_center_id = ? WHERE id = ?',
        [defaults.e, ctx.expense],
      );
    }
  }, 120000);
  it("phase 4: allocation keys move a source center's expenses to targets on the same account; P&L unchanged; one run per period; reversible", async () => {
    const svc = app.get(CostAllocationService);
    const reports = app.get(CostCenterReportService);
    const journals = app.get(JournalEntryService);
    const header = await center('E2E-CC', 'E2E إنتاج');
    const source = await center('E2E-CC-5', 'E2E خدمات مساندة');
    const showroom = await center('E2E-CC-2', 'E2E معرض');
    const admin = await center('E2E-CC-3', 'E2E إدارة');
    const [period] = await ds.query<{ end: string; name: string }[]>(
      "SELECT DATE_FORMAT(end_date, '%Y-%m-%d') AS end, name FROM accounting_periods WHERE id = ?",
      [ctx.period.id],
    );
    const q = {
      fiscalYearId: ctx.period.fiscal_year_id,
      fromDate: today,
      toDate: period.end,
    };
    const amountOf = (
      r: Awaited<ReturnType<typeof reports.income>>,
      key: string,
    ) => r.rows.find((x) => x.accountId === ctx.expense)?.amounts[key] ?? 0;

    // A run already posted on this dev period (an earlier, interrupted run) is undone first.
    for (const run of (await svc.listRuns()).filter(
      (r) => r.periodId === ctx.period.id && r.status === 'posted',
    ))
      await svc.reverse(run.id, 'e2e cleanup', ctx.adminId);

    const base = {
      name: 'E2E توزيع',
      sourceCostCenterId: source.id,
      accountId: ctx.expense,
    };
    await expect(
      svc.createRule(
        { ...base, targets: [{ costCenterId: showroom.id, percent: 50 }] },
        ctx.adminId,
      ),
    ).rejects.toThrow(/100%/);
    await expect(
      svc.createRule(
        {
          ...base,
          targets: [
            { costCenterId: source.id, percent: 50 },
            { costCenterId: showroom.id, percent: 50 },
          ],
        },
        ctx.adminId,
      ),
    ).rejects.toThrow(/المصدر/);
    await expect(
      svc.createRule(
        { ...base, targets: [{ costCenterId: header.id, percent: 100 }] },
        ctx.adminId,
      ),
    ).rejects.toThrow(/مركز رئيسي/);

    const rule = await svc.createRule(
      {
        ...base,
        targets: [
          { costCenterId: showroom.id, percent: 60 },
          { costCenterId: admin.id, percent: 40 },
        ],
      },
      ctx.adminId,
    );
    const posted: string[] = [];
    let runId: string | null = null;
    try {
      const draft = await manualDraft([
        {
          accountId: ctx.expense,
          debit: 100.01,
          credit: 0,
          costCenterId: source.id,
        },
        {
          accountId: ctx.cash,
          debit: 0,
          credit: 100.01,
          treasuryId: ctx.treasuryId,
        },
      ]);
      posted.push((await journals.post(draft.id, ctx.adminId)).id);

      const preview = await svc.preview(ctx.period.id);
      const mine = preview.rules.find((r) => r.ruleId === rule.id);
      expect(mine?.total).toBeGreaterThanOrEqual(100.01 - 0.001);
      expect(preview.postedRun).toBeNull();

      const before = await reports.income(q, null);
      const statementBefore = await app
        .get(FinancialStatementsService)
        .incomeStatement(q, null);
      const run = await svc.post(ctx.period.id, 'e2e', ctx.adminId);
      runId = run.id;
      const after = await reports.income(q, null);
      const statementAfter = await app
        .get(FinancialStatementsService)
        .incomeStatement(q, null);
      // Same accounts → the income statement does not move.
      expect(statementAfter.netProfit).toBeCloseTo(
        statementBefore.netProfit,
        2,
      );
      const moved = amountOf(before, source.id);
      expect(moved).toBeGreaterThanOrEqual(100.01 - 0.001);
      expect(amountOf(after, source.id)).toBeCloseTo(0, 2);
      const toShowroom =
        amountOf(after, showroom.id) - amountOf(before, showroom.id);
      const toAdmin = amountOf(after, admin.id) - amountOf(before, admin.id);
      expect(toShowroom + toAdmin).toBeCloseTo(moved, 2);
      expect(toAdmin).toBeCloseTo(Math.round(moved * 0.4 * 100) / 100, 2);

      const [je] = await ds.query<
        { source_type: string; total_debit: string }[]
      >('SELECT source_type, total_debit FROM journal_entries WHERE id = ?', [
        run.journalEntryId,
      ]);
      expect(je.source_type).toBe(JournalSourceType.COST_ALLOCATION);

      await expect(svc.post(ctx.period.id, null, ctx.adminId)).rejects.toThrow(
        /تم توزيع/,
      );
      expect((await svc.preview(ctx.period.id)).postedRun?.id).toBe(run.id);

      await svc.reverse(run.id, 'e2e', ctx.adminId);
      runId = null;
      const back = await reports.income(q, null);
      expect(amountOf(back, source.id)).toBeCloseTo(moved, 2);
      expect(amountOf(back, showroom.id)).toBeCloseTo(
        amountOf(before, showroom.id),
        2,
      );
      await expect(svc.reverse(run.id, 'e2e', ctx.adminId)).rejects.toThrow(
        /معكوس/,
      );
    } finally {
      if (runId) await svc.reverse(runId, 'e2e', ctx.adminId);
      for (const id of posted) await reverse(id);
      await svc.removeRule(rule.id, ctx.adminId);
    }
  }, 180000);
  it('dashboard: KPIs, header roll-up, unallocated, drill-down and lines reconcile with the income statement; a reversal nets to zero', async () => {
    const header = await center('E2E-CC', 'E2E إنتاج');
    const workshop = await center('E2E-CC-1', 'E2E ورشة', header.id);
    const showroom = await center('E2E-CC-2', 'E2E معرض', header.id);
    const dash = app.get(CostCenterDashboardService);
    const journals = app.get(JournalEntryService);
    const q = {
      dateFrom: today,
      dateTo: today,
      compare: 'none',
    } as CostCenterDashboardQueryDto;
    const lq = (extra: Partial<CostCenterLinesQueryDto> = {}) =>
      ({ ...q, perPage: 200, ...extra }) as CostCenterLinesQueryDto;
    const rowOf = (d: Awaited<ReturnType<typeof dash.dashboard>>, id: string) =>
      d.rows.find((r) => r.id === id)!;

    const [defaults] = await ds.query<{ e: string | null; r: string | null }[]>(
      `SELECT (SELECT default_cost_center_id FROM chart_of_accounts WHERE id = ?) AS e,
              (SELECT default_cost_center_id FROM chart_of_accounts WHERE id = ?) AS r`,
      [ctx.expense, ctx.revenue],
    );
    await ds.query(
      'UPDATE chart_of_accounts SET default_cost_center_id = NULL WHERE id IN (?, ?)',
      [ctx.expense, ctx.revenue],
    );

    const before = await dash.dashboard(q, null);
    const beforeShowroom = await dash.detail(showroom.id, q, null);
    const beforeUn = await dash.detail('unallocated', q, null);
    const beforeLines = await dash.lines(showroom.id, lq(), null);
    const posted: string[] = [];
    try {
      // One entry, several centers + one untagged line.
      const draft = await manualDraft([
        {
          accountId: ctx.expense,
          debit: 40.25,
          credit: 0,
          costCenterId: workshop.id,
        },
        {
          accountId: ctx.expense,
          debit: 9,
          credit: 0,
          costCenterId: showroom.id,
        },
        {
          accountId: ctx.revenue,
          debit: 0,
          credit: 100,
          costCenterId: showroom.id,
        },
        { accountId: ctx.expense, debit: 3, credit: 0 },
        {
          accountId: ctx.cash,
          debit: 100,
          credit: 0,
          treasuryId: ctx.treasuryId,
        },
        {
          accountId: ctx.cash,
          debit: 0,
          credit: 52.25,
          treasuryId: ctx.treasuryId,
        },
      ]);
      const entry = await journals.post(draft.id, ctx.adminId);
      posted.push(entry.id);

      const after = await dash.dashboard(q, null);
      expect(after.kpis.revenue - before.kpis.revenue).toBeCloseTo(100, 2);
      expect(after.kpis.expenses - before.kpis.expenses).toBeCloseTo(49.25, 2);
      expect(
        after.kpis.unallocated!.expenses - before.kpis.unallocated!.expenses,
      ).toBeCloseTo(3, 2);
      // header = Σ children (no double counting)
      const dHeader =
        rowOf(after, header.id).expenses - rowOf(before, header.id).expenses;
      const dWorkshop =
        rowOf(after, workshop.id).expenses -
        rowOf(before, workshop.id).expenses;
      const dShowroom =
        rowOf(after, showroom.id).expenses -
        rowOf(before, showroom.id).expenses;
      expect(dWorkshop).toBeCloseTo(40.25, 2);
      expect(dShowroom).toBeCloseTo(9, 2);
      expect(dHeader).toBeCloseTo(dWorkshop + dShowroom, 2);
      expect(rowOf(after, showroom.id).showsProfit).toBe(true);
      // Σ leaves = KPI total
      const leafSum = after.rows
        .filter((r) => !r.isHeader)
        .reduce((s, r) => s + r.expenses, 0);
      expect(leafSum).toBeCloseTo(after.kpis.expenses, 2);

      // Σ centers + unallocated = income statement net profit
      const statement = await app
        .get(FinancialStatementsService)
        .incomeStatement(
          {
            fiscalYearId: ctx.period.fiscal_year_id,
            fromDate: today,
            toDate: today,
          },
          null,
        );
      expect(after.reconciliation!.totalNet).toBeCloseTo(
        statement.netProfit,
        2,
      );
      expect(after.trend.total.net.reduce((s, v) => s + v, 0)).toBeCloseTo(
        after.kpis.net,
        2,
      );

      // branch filter / empty branch scope
      const scoped = await dash.dashboard(
        { ...q, branchId: ctx.branchId },
        null,
      );
      expect(scoped.kpis.revenue).toBeGreaterThanOrEqual(100);
      const none = await dash.dashboard(q, []);
      expect(none.kpis.revenue).toBe(0);
      expect(none.kpis.expenses).toBe(0);

      // center filter = the subtree only; unallocated out of scope
      const sub = await dash.dashboard({ ...q, costCenterId: header.id }, null);
      expect(sub.scoped).toBe(true);
      expect(sub.kpis.unallocated).toBeNull();
      expect(
        sub.rows.every(
          (r) =>
            [header.id, workshop.id, showroom.id].includes(r.id) ||
            r.parentId === header.id,
        ),
      ).toBe(true);
      expect(sub.kpis.expenses).toBeCloseTo(
        rowOf(after, header.id).expenses,
        2,
      );

      // drill-down: totals, accounts and the paginated lines agree
      const det = await dash.detail(showroom.id, q, null);
      expect(det.totals.revenue - beforeShowroom.totals.revenue).toBeCloseTo(
        100,
        2,
      );
      expect(det.totals.expenses - beforeShowroom.totals.expenses).toBeCloseTo(
        9,
        2,
      );
      expect(det.totals.expenses).toBeCloseTo(
        rowOf(after, showroom.id).expenses,
        2,
      );
      const accSum = det.accounts.reduce(
        (s, a) => s + (a.accountType === 'revenue' ? a.net : -a.net),
        0,
      );
      expect(accSum).toBeCloseTo(det.totals.net, 2);
      const headerDet = await dash.detail(header.id, q, null);
      expect(
        headerDet.children.reduce((s, c) => s + c.expenses, 0),
      ).toBeCloseTo(headerDet.totals.expenses, 2);

      const lines = await dash.lines(showroom.id, lq(), null);
      expect(lines.total - beforeLines.total).toBe(2);
      expect(lines.totals.credit - lines.totals.debit).toBeCloseTo(
        det.totals.net,
        2,
      );
      const mine = await dash.lines(
        showroom.id,
        lq({ search: entry.entryNumber! }),
        null,
      );
      expect(mine.rows.length).toBe(2);
      expect(mine.rows.every((r) => r.entryId === entry.id)).toBe(true);
      const page2 = await dash.lines(
        showroom.id,
        lq({ perPage: 1, page: 2, search: entry.entryNumber! }),
        null,
      );
      expect(page2.rows.length).toBe(1);
      expect(page2.total).toBe(2);

      const un = await dash.detail('unallocated', q, null);
      expect(un.totals.expenses - beforeUn.totals.expenses).toBeCloseTo(3, 2);

      // reversal: everything back to where it was
      await reverse(entry.id);
      posted.pop();
      const back = await dash.dashboard(q, null);
      expect(back.kpis.revenue).toBeCloseTo(before.kpis.revenue, 2);
      expect(back.kpis.expenses).toBeCloseTo(before.kpis.expenses, 2);
      expect(rowOf(back, header.id).expenses).toBeCloseTo(
        rowOf(before, header.id).expenses,
        2,
      );
      expect(back.kpis.unallocated!.expenses).toBeCloseTo(
        before.kpis.unallocated!.expenses,
        2,
      );
    } finally {
      for (const id of posted) await reverse(id);
      await ds.query(
        'UPDATE chart_of_accounts SET default_cost_center_id = ? WHERE id = ?',
        [defaults.e, ctx.expense],
      );
      await ds.query(
        'UPDATE chart_of_accounts SET default_cost_center_id = ? WHERE id = ?',
        [defaults.r, ctx.revenue],
      );
    }
  }, 180000);
});
