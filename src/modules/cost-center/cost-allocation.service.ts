import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import { AccountingPeriod } from '../accounting-period/entities/accounting-period.entity';
import { ChartOfAccount } from '../chart-of-account/entities/chart-of-account.entity';
import { AccountType } from '../chart-of-account/enums/account.enum';
import { JournalEntry } from '../journal-entry/entities/journal-entry.entity';
import { JournalSourceType } from '../journal-entry/enums/journal-entry.enum';
import { JournalEntryService } from '../journal-entry/journal-entry.service';
import {
  buildReversalLines,
  JournalLineInput,
  round2,
} from '../journal-entry/journal-entry.rules';
import { SaveCostAllocationRuleDto } from './dto/cost-allocation.dto';
import {
  CostAllocationRule,
  CostAllocationRuleTarget,
} from './entities/cost-allocation-rule.entity';
import {
  CostAllocationRun,
  CostAllocationRunStatus,
} from './entities/cost-allocation-run.entity';
import { CostCenter } from './entities/cost-center.entity';

export interface CostAllocationRuleView {
  id: string;
  name: string;
  sourceCostCenterId: string;
  sourceName: string;
  accountId: string | null;
  accountName: string | null;
  isActive: boolean;
  notes: string | null;
  targets: { costCenterId: string; name: string; percent: number }[];
}

export interface AllocationPreviewRule {
  ruleId: string;
  name: string;
  sourceName: string;
  total: number;
  accounts: { accountId: string; code: string; name: string; amount: number }[];
  targets: {
    costCenterId: string;
    name: string;
    percent: number;
    amount: number;
  }[];
}

export interface AllocationPreview {
  period: {
    id: string;
    name: string;
    startDate: string;
    endDate: string;
    isClosed: boolean;
  };
  postedRun: {
    id: string;
    entryNumber: string | null;
    totalAmount: number;
  } | null;
  rules: AllocationPreviewRule[];
  total: number;
  lineCount: number;
}

const PCT_TOLERANCE = 0.01;

/** One balance to move: the net expense of (rule, account, branch). */
interface Slice {
  rule: CostAllocationRule;
  accountId: string;
  branchId: string | null;
  amount: number; // debit − credit on the source center (negative = net credit)
}

/**
 * «توزيع المصاريف المشتركة»: fixed-percentage keys from a source center to
 * receiving centers, posted once per accounting period as ONE system entry on
 * the SAME accounts (credit the source center, debit the targets — or the
 * opposite for a net credit), so the income statement and every account
 * balance stay exactly the same; only the centers change. The allocation reads
 * the period's posted lines on the source center, excluding year-end closing and
 * earlier allocations (one step — what a target receives is not re-allocated).
 */
@Injectable()
export class CostAllocationService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(CostAllocationRule)
    private readonly rules: Repository<CostAllocationRule>,
    @InjectRepository(CostAllocationRun)
    private readonly runs: Repository<CostAllocationRun>,
    private readonly journals: JournalEntryService,
  ) {}

  // ─────────────────────────────── rules ───────────────────────────────

  async listRules(): Promise<CostAllocationRuleView[]> {
    const rows = await this.rules.find({
      relations: { targets: true },
      order: { name: 'ASC' },
    });
    return this.views(rows, this.dataSource.manager);
  }

  async createRule(dto: SaveCostAllocationRuleDto, actorId?: string) {
    return this.dataSource.transaction(async (m) => {
      await this.validate(dto, null, m);
      const rule = m.getRepository(CostAllocationRule).create({
        name: dto.name.trim(),
        sourceCostCenterId: dto.sourceCostCenterId,
        accountId: dto.accountId ?? null,
        isActive: dto.isActive ?? true,
        notes: dto.notes?.trim() || null,
        createdBy: actorId ?? null,
        targets: dto.targets.map((t) =>
          m.getRepository(CostAllocationRuleTarget).create({
            costCenterId: t.costCenterId,
            percent: String(t.percent),
          }),
        ),
      });
      const saved = await m.getRepository(CostAllocationRule).save(rule);
      return (await this.views([saved], m))[0];
    });
  }

  async updateRule(
    id: string,
    dto: SaveCostAllocationRuleDto,
    actorId?: string,
  ) {
    return this.dataSource.transaction(async (m) => {
      const repo = m.getRepository(CostAllocationRule);
      const rule = await repo.findOne({ where: { id } });
      if (!rule) throw new NotFoundException('لم يتم العثور على مفتاح التوزيع');
      await this.validate(dto, id, m);
      await m.getRepository(CostAllocationRuleTarget).delete({ ruleId: id });
      rule.name = dto.name.trim();
      rule.sourceCostCenterId = dto.sourceCostCenterId;
      rule.accountId = dto.accountId ?? null;
      rule.isActive = dto.isActive ?? rule.isActive;
      rule.notes = dto.notes?.trim() || null;
      rule.updatedBy = actorId ?? null;
      await repo.save(rule);
      await m.getRepository(CostAllocationRuleTarget).save(
        dto.targets.map((t) =>
          m.getRepository(CostAllocationRuleTarget).create({
            ruleId: id,
            costCenterId: t.costCenterId,
            percent: String(t.percent),
          }),
        ),
      );
      const fresh = await repo.findOneOrFail({
        where: { id },
        relations: { targets: true },
      });
      return (await this.views([fresh], m))[0];
    });
  }

  /** Posted runs keep their journal entries; the key itself can go. */
  async removeRule(id: string, actorId?: string): Promise<void> {
    const rule = await this.rules.findOne({ where: { id } });
    if (!rule) throw new NotFoundException('لم يتم العثور على مفتاح التوزيع');
    rule.deletedBy = actorId ?? null;
    await this.rules.save(rule);
    await this.rules.softDelete(id);
  }

  private async validate(
    dto: SaveCostAllocationRuleDto,
    selfId: string | null,
    m: EntityManager,
  ): Promise<void> {
    const targetIds = dto.targets.map((t) => t.costCenterId);
    if (new Set(targetIds).size !== targetIds.length)
      throw new BadRequestException('مركز مستفيد مكرر في نفس المفتاح');
    if (targetIds.includes(dto.sourceCostCenterId))
      throw new BadRequestException('مركز المصدر لا يكون من المراكز المستفيدة');
    const sum = dto.targets.reduce((s, t) => s + Number(t.percent), 0);
    if (Math.abs(sum - 100) > PCT_TOLERANCE)
      throw new BadRequestException(
        `مجموع النسب يجب أن يكون 100% (الحالي ${round2(sum)}%)`,
      );

    const ids = [dto.sourceCostCenterId, ...targetIds];
    const centers = await m
      .getRepository(CostCenter)
      .find({ where: { id: In(ids) } });
    const byId = new Map(centers.map((c) => [c.id, c]));
    for (const id of ids) {
      const c = byId.get(id);
      const role =
        id === dto.sourceCostCenterId ? 'مركز المصدر' : 'المركز المستفيد';
      if (!c) throw new BadRequestException(`${role} غير موجود`);
      if (c.isHeader)
        throw new BadRequestException(
          `«${c.name}» مركز رئيسي للتجميع فقط — اختر مركزاً فرعياً`,
        );
      if (!c.isActive)
        throw new BadRequestException(`مركز التكلفة «${c.name}» غير نشط`);
    }

    if (dto.accountId) {
      const a = await m
        .getRepository(ChartOfAccount)
        .findOne({ where: { id: dto.accountId } });
      if (!a) throw new BadRequestException('الحساب غير موجود');
      if (a.accountType !== AccountType.EXPENSE)
        throw new BadRequestException(
          `«${a.accountNameAr}» ليس حساب مصروفات — التوزيع على المصروفات فقط`,
        );
    }

    // Same source + same account (or both «all accounts») twice would allocate twice.
    const others = await m.getRepository(CostAllocationRule).find({
      relations: { targets: true },
    });
    const live = others.filter((r) => r.id !== selfId && r.isActive);
    const clash = live.find(
      (r) =>
        r.sourceCostCenterId === dto.sourceCostCenterId &&
        (r.accountId ?? null) === (dto.accountId ?? null),
    );
    if (clash && (dto.isActive ?? true))
      throw new BadRequestException(
        `يوجد مفتاح آخر «${clash.name}» لنفس المركز ونفس الحساب`,
      );
    // One step only: a receiving center is not itself a source, and vice versa.
    if (dto.isActive ?? true) {
      const sources = new Set(live.map((r) => r.sourceCostCenterId));
      const received = new Set(
        live.flatMap((r) => r.targets.map((t) => t.costCenterId)),
      );
      const chained = targetIds.find((t) => sources.has(t));
      if (chained)
        throw new BadRequestException(
          `«${byId.get(chained)?.name ?? ''}» مركز مصدر في مفتاح آخر — التوزيع خطوة واحدة، لا يُوزَّع على مركز يُوزِّع`,
        );
      if (received.has(dto.sourceCostCenterId))
        throw new BadRequestException(
          `«${byId.get(dto.sourceCostCenterId)?.name ?? ''}» مركز مستفيد في مفتاح آخر — التوزيع خطوة واحدة`,
        );
    }
  }

  private async views(
    rows: CostAllocationRule[],
    m: EntityManager,
  ): Promise<CostAllocationRuleView[]> {
    const centerIds = new Set<string>();
    const accountIds = new Set<string>();
    for (const r of rows) {
      centerIds.add(r.sourceCostCenterId);
      for (const t of r.targets ?? []) centerIds.add(t.costCenterId);
      if (r.accountId) accountIds.add(r.accountId);
    }
    const centers = centerIds.size
      ? await m
          .getRepository(CostCenter)
          .find({ where: { id: In([...centerIds]) }, withDeleted: true })
      : [];
    const accounts = accountIds.size
      ? await m
          .getRepository(ChartOfAccount)
          .find({ where: { id: In([...accountIds]) }, withDeleted: true })
      : [];
    const cName = new Map(centers.map((c) => [c.id, `${c.code} — ${c.name}`]));
    const aName = new Map(
      accounts.map((a) => [a.id, `${a.accountCode} — ${a.accountNameAr}`]),
    );
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      sourceCostCenterId: r.sourceCostCenterId,
      sourceName: cName.get(r.sourceCostCenterId) ?? '',
      accountId: r.accountId,
      accountName: r.accountId ? (aName.get(r.accountId) ?? '') : null,
      isActive: r.isActive,
      notes: r.notes,
      targets: (r.targets ?? [])
        .map((t) => ({
          costCenterId: t.costCenterId,
          name: cName.get(t.costCenterId) ?? '',
          percent: Number(t.percent),
        }))
        .sort((a, b) => b.percent - a.percent),
    }));
  }

  // ─────────────────────────────── runs ───────────────────────────────

  async listRuns() {
    const rows = await this.dataSource.query<
      {
        id: string;
        periodId: string;
        periodName: string;
        entryDate: string;
        status: string;
        totalAmount: string;
        ruleCount: number;
        journalEntryId: string | null;
        entryNumber: string | null;
        reversalJournalEntryId: string | null;
        reversalNumber: string | null;
        reversalReason: string | null;
        notes: string | null;
        createdAt: string;
      }[]
    >(
      `SELECT r.id, r.accounting_period_id AS periodId, p.name AS periodName,
              DATE_FORMAT(r.entry_date, '%Y-%m-%d') AS entryDate, r.status, r.total_amount AS totalAmount,
              r.rule_count AS ruleCount, r.journal_entry_id AS journalEntryId, je.entry_number AS entryNumber,
              r.reversal_journal_entry_id AS reversalJournalEntryId, rj.entry_number AS reversalNumber,
              r.reversal_reason AS reversalReason, r.notes, r.created_at AS createdAt
         FROM cost_allocation_runs r
         LEFT JOIN accounting_periods p ON p.id = r.accounting_period_id
         LEFT JOIN journal_entries je ON je.id = r.journal_entry_id
         LEFT JOIN journal_entries rj ON rj.id = r.reversal_journal_entry_id
        WHERE r.deleted_at IS NULL
        ORDER BY r.entry_date DESC, r.created_at DESC`,
    );
    return rows.map((r) => ({
      ...r,
      totalAmount: Number(r.totalAmount),
      ruleCount: Number(r.ruleCount),
    }));
  }

  /** What posting the period would do (nothing is written). */
  async preview(periodId: string): Promise<AllocationPreview> {
    const m = this.dataSource.manager;
    const period = await this.period(periodId, m);
    const posted = await this.postedRun(periodId, m);
    const { slices, centerName } = await this.compute(period, m);
    return this.summarize(period, posted, slices, centerName, m);
  }

  async post(
    periodId: string,
    notes: string | null | undefined,
    actorId?: string,
  ) {
    return this.dataSource.transaction(async (m) => {
      const period = await this.period(periodId, m);
      if (period.isClosed)
        throw new BadRequestException(
          'الفترة المحاسبية مغلقة — افتحها أولاً لترحيل التوزيع',
        );
      // Lock the period row so two users cannot post the same period together.
      await m.query(
        'SELECT id FROM accounting_periods WHERE id = ? FOR UPDATE',
        [periodId],
      );
      if (await this.postedRun(periodId, m))
        throw new BadRequestException(
          'تم توزيع هذه الفترة بالفعل — اعكس التوزيع السابق أولاً لإعادة التوزيع',
        );
      const { slices } = await this.compute(period, m);
      const lines = this.lines(slices);
      if (!lines.length)
        throw new BadRequestException(
          'لا توجد مصروفات على مراكز المصدر في هذه الفترة للتوزيع',
        );

      const total = round2(slices.reduce((s, x) => s + x.amount, 0));
      const run = await m.getRepository(CostAllocationRun).save(
        m.getRepository(CostAllocationRun).create({
          accountingPeriodId: period.id,
          fiscalYearId: period.fiscalYearId,
          entryDate: period.endDate,
          status: CostAllocationRunStatus.POSTED,
          totalAmount: String(total),
          ruleCount: new Set(slices.map((s) => s.rule.id)).size,
          notes: notes?.trim() || null,
          createdBy: actorId ?? null,
        }),
      );
      const je = await this.journals.createSystemJournalEntry(
        {
          sourceType: JournalSourceType.COST_ALLOCATION,
          sourceId: run.id,
          sourceNumber: period.name,
          entryDate: period.endDate,
          fiscalYearId: period.fiscalYearId,
          accountingPeriodId: period.id,
          branchId: null,
          description: `توزيع المصاريف المشتركة على مراكز التكلفة — ${period.name}`,
          lines,
          actorId: actorId ?? null,
        },
        m,
      );
      run.journalEntryId = je.id;
      await m.getRepository(CostAllocationRun).save(run);
      return {
        id: run.id,
        journalEntryId: je.id,
        entryNumber: je.entryNumber,
        totalAmount: total,
      };
    });
  }

  /** Opposite entry on the same date (the period must still be open). */
  async reverse(runId: string, reason: string, actorId?: string) {
    return this.dataSource.transaction(async (m) => {
      const run = await m.getRepository(CostAllocationRun).findOne({
        where: { id: runId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!run) throw new NotFoundException('لم يتم العثور على التوزيع');
      if (run.status !== CostAllocationRunStatus.POSTED || !run.journalEntryId)
        throw new BadRequestException('هذا التوزيع معكوس بالفعل');
      const original = await m.getRepository(JournalEntry).findOne({
        where: { id: run.journalEntryId },
        relations: { lines: true },
        order: { lines: { lineNumber: 'ASC' } },
      });
      if (!original) throw new BadRequestException('تعذّر إيجاد قيد التوزيع');
      const period = await this.period(run.accountingPeriodId, m);
      if (period.isClosed)
        throw new BadRequestException(
          'الفترة المحاسبية مغلقة — افتحها أولاً لعكس التوزيع',
        );
      const reversal = await this.journals.createSystemJournalEntry(
        {
          sourceType: JournalSourceType.COST_ALLOCATION,
          sourceId: run.id,
          sourceNumber: period.name,
          entryDate: run.entryDate,
          fiscalYearId: run.fiscalYearId,
          accountingPeriodId: run.accountingPeriodId,
          branchId: null,
          description: `عكس توزيع المصاريف المشتركة — ${period.name} — ${reason}`,
          reversalOfJournalEntryId: original.id,
          lines: buildReversalLines(original.lines, 'عكس توزيع'),
          actorId: actorId ?? null,
        },
        m,
      );
      await this.journals.markEntryReversed(
        original.id,
        reversal.id,
        reason,
        actorId,
        m,
      );
      run.status = CostAllocationRunStatus.REVERSED;
      run.reversalJournalEntryId = reversal.id;
      run.reversedAt = new Date();
      run.reversedBy = actorId ?? null;
      run.reversalReason = reason;
      await m.getRepository(CostAllocationRun).save(run);
      return {
        id: run.id,
        reversalJournalEntryId: reversal.id,
        entryNumber: reversal.entryNumber,
      };
    });
  }

  // ─────────────────────────────── engine ───────────────────────────────

  private async period(
    id: string,
    m: EntityManager,
  ): Promise<AccountingPeriod> {
    const p = await m
      .getRepository(AccountingPeriod)
      .findOne({ where: { id } });
    if (!p) throw new NotFoundException('الفترة المحاسبية غير موجودة');
    return p;
  }

  private async postedRun(periodId: string, m: EntityManager) {
    return m.getRepository(CostAllocationRun).findOne({
      where: {
        accountingPeriodId: periodId,
        status: CostAllocationRunStatus.POSTED,
      },
    });
  }

  /**
   * The balances to move. A rule with an account takes that account; a rule
   * without one takes every other expense account of its source center.
   */
  private async compute(
    period: AccountingPeriod,
    m: EntityManager,
  ): Promise<{ slices: Slice[]; centerName: Map<string, string> }> {
    const rules = (
      await m.getRepository(CostAllocationRule).find({
        where: { isActive: true },
        relations: { targets: true },
      })
    ).filter((r) => r.targets?.length);
    const centerIds = new Set<string>();
    for (const r of rules) {
      centerIds.add(r.sourceCostCenterId);
      for (const t of r.targets) centerIds.add(t.costCenterId);
    }
    const centers = centerIds.size
      ? await m
          .getRepository(CostCenter)
          .find({ where: { id: In([...centerIds]) } })
      : [];
    const byId = new Map(centers.map((c) => [c.id, c]));
    const centerName = new Map(
      centers.map((c) => [c.id, `${c.code} — ${c.name}`]),
    );
    for (const r of rules) {
      for (const id of [
        r.sourceCostCenterId,
        ...r.targets.map((t) => t.costCenterId),
      ]) {
        const c = byId.get(id);
        if (!c || !c.isActive || c.isHeader)
          throw new BadRequestException(
            `مفتاح التوزيع «${r.name}»: المركز ${c ? `«${c.name}» غير نشط أو رئيسي` : 'غير موجود'} — عدّل المفتاح أو أوقفه`,
          );
      }
    }
    if (!rules.length) return { slices: [], centerName };

    const sources = [...new Set(rules.map((r) => r.sourceCostCenterId))];
    const rows = await m.query<
      {
        centerId: string;
        accountId: string;
        branchId: string | null;
        amount: string;
      }[]
    >(
      `SELECT l.cost_center_id AS centerId, l.account_id AS accountId, l.branch_id AS branchId,
              COALESCE(SUM(l.debit - l.credit), 0) AS amount
         FROM journal_entry_lines l
         JOIN journal_entries je ON je.id = l.journal_entry_id
         JOIN chart_of_accounts a ON a.id = l.account_id
        WHERE je.is_posted = 1 AND je.deleted_at IS NULL
          AND je.entry_date >= ? AND je.entry_date <= ?
          AND je.source_type NOT IN (?, ?)
          AND a.account_type = ?
          AND l.cost_center_id IN (${sources.map(() => '?').join(',')})
        GROUP BY l.cost_center_id, l.account_id, l.branch_id`,
      [
        period.startDate,
        period.endDate,
        JournalSourceType.FISCAL_YEAR_CLOSING,
        JournalSourceType.COST_ALLOCATION,
        AccountType.EXPENSE,
        ...sources,
      ],
    );

    const slices: Slice[] = [];
    for (const row of rows) {
      const amount = round2(Number(row.amount));
      if (Math.abs(amount) < 0.005) continue;
      const own = rules.filter((r) => r.sourceCostCenterId === row.centerId);
      const rule =
        own.find((r) => r.accountId === row.accountId) ??
        own.find((r) => !r.accountId);
      if (!rule) continue;
      slices.push({
        rule,
        accountId: row.accountId,
        branchId: row.branchId,
        amount,
      });
    }
    return { slices, centerName };
  }

  /** Shares by percent, rounding difference on the last target. */
  private shares(rule: CostAllocationRule, amount: number) {
    const targets = [...rule.targets].sort(
      (a, b) => Number(a.percent) - Number(b.percent),
    );
    let used = 0;
    return targets.map((t, i) => {
      const value =
        i === targets.length - 1
          ? round2(amount - used)
          : round2((amount * Number(t.percent)) / 100);
      used = round2(used + value);
      return {
        costCenterId: t.costCenterId,
        percent: Number(t.percent),
        value,
      };
    });
  }

  private lines(slices: Slice[]): JournalLineInput[] {
    const out: JournalLineInput[] = [];
    for (const s of slices) {
      const abs = Math.abs(s.amount);
      const outOfSource = s.amount > 0; // net debit: credit the source, debit the targets
      const what = `توزيع «${s.rule.name}»`;
      out.push({
        accountId: s.accountId,
        debit: outOfSource ? 0 : abs,
        credit: outOfSource ? abs : 0,
        branchId: s.branchId,
        costCenterId: s.rule.sourceCostCenterId,
        description: `${what} — من مركز المصدر`,
      });
      for (const sh of this.shares(s.rule, abs)) {
        if (sh.value <= 0) continue;
        out.push({
          accountId: s.accountId,
          debit: outOfSource ? sh.value : 0,
          credit: outOfSource ? 0 : sh.value,
          branchId: s.branchId,
          costCenterId: sh.costCenterId,
          description: `${what} — ${sh.percent}%`,
        });
      }
    }
    return out;
  }

  private async summarize(
    period: AccountingPeriod,
    posted: CostAllocationRun | null,
    slices: Slice[],
    centerName: Map<string, string>,
    m: EntityManager,
  ): Promise<AllocationPreview> {
    const accountIds = [...new Set(slices.map((s) => s.accountId))];
    const accounts = accountIds.length
      ? await m
          .getRepository(ChartOfAccount)
          .find({ where: { id: In(accountIds) }, withDeleted: true })
      : [];
    const acc = new Map(accounts.map((a) => [a.id, a]));

    const byRule = new Map<string, AllocationPreviewRule>();
    for (const s of slices) {
      const r =
        byRule.get(s.rule.id) ??
        ({
          ruleId: s.rule.id,
          name: s.rule.name,
          sourceName: centerName.get(s.rule.sourceCostCenterId) ?? '',
          total: 0,
          accounts: [],
          targets: this.shares(s.rule, 0).map((t) => ({
            costCenterId: t.costCenterId,
            name: centerName.get(t.costCenterId) ?? '',
            percent: t.percent,
            amount: 0,
          })),
        } satisfies AllocationPreviewRule);
      r.total = round2(r.total + s.amount);
      const a = acc.get(s.accountId);
      const row = r.accounts.find((x) => x.accountId === s.accountId);
      if (row) row.amount = round2(row.amount + s.amount);
      else
        r.accounts.push({
          accountId: s.accountId,
          code: a?.accountCode ?? '',
          name: a?.accountNameAr ?? '',
          amount: s.amount,
        });
      const sign = s.amount < 0 ? -1 : 1;
      for (const sh of this.shares(s.rule, Math.abs(s.amount))) {
        const t = r.targets.find((x) => x.costCenterId === sh.costCenterId);
        if (t) t.amount = round2(t.amount + sign * sh.value);
      }
      byRule.set(s.rule.id, r);
    }
    for (const r of byRule.values())
      r.accounts.sort((a, b) => a.code.localeCompare(b.code));

    let entryNumber: string | null = null;
    if (posted?.journalEntryId) {
      const je = await m.getRepository(JournalEntry).findOne({
        where: { id: posted.journalEntryId },
        select: { id: true, entryNumber: true },
      });
      entryNumber = je?.entryNumber ?? null;
    }
    return {
      period: {
        id: period.id,
        name: period.name,
        startDate: period.startDate,
        endDate: period.endDate,
        isClosed: period.isClosed,
      },
      postedRun: posted
        ? {
            id: posted.id,
            entryNumber,
            totalAmount: Number(posted.totalAmount),
          }
        : null,
      rules: [...byRule.values()],
      total: round2(slices.reduce((s, x) => s + x.amount, 0)),
      lineCount: this.lines(slices).length,
    };
  }
}
