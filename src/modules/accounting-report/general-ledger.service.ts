import { Injectable, NotFoundException } from '@nestjs/common';
import { applyBranchScope } from "../../common/utils/branch-scope.util";
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository, SelectQueryBuilder } from 'typeorm';
import { JournalEntryLine } from '../journal-entry/entities/journal-entry-line.entity';
import { ChartOfAccount } from '../chart-of-account/entities/chart-of-account.entity';
import { FiscalYear } from '../fiscal-year/entities/fiscal-year.entity';
import { AccountingPeriod } from '../accounting-period/entities/accounting-period.entity';
import { buildPaginationMeta } from '../../common/utils/pagination.util';
import { PaginationMeta } from '../../common/interfaces/api-response.interface';
import { GeneralLedgerQueryDto } from './dto/general-ledger-query.dto';
import { BalanceSide, round2, runningBalances, sideOf } from './ledger-math';
import { resolveReportRange } from './report-range.util';

export interface GeneralLedgerMovement {
  journalEntryId: string;
  entryNumber: string | null;
  date: string;
  description: string | null;
  sourceType: string;
  /** The document behind the entry (for a link to it). */
  sourceId: string | null;
  sourceNumber: string | null;
  costCenterId: string | null;
  costCenterName: string | null;
  /** The customer / supplier the entry is about (both on a direct transfer: customer paid supplier). */
  customerName: string | null;
  supplierName: string | null;
  debit: number;
  credit: number;
  runningBalance: number;
  runningBalanceSide: BalanceSide;
}

export interface GeneralLedgerReport {
  account: {
    id: string;
    code: string;
    name: string;
    accountType: string;
    accountNature: string;
  };
  period: { from: string; to: string };
  openingBalance: { amount: number; side: BalanceSide };
  movements: GeneralLedgerMovement[];
  totals: {
    debit: number;
    credit: number;
    closingBalance: number;
    closingBalanceSide: BalanceSide;
  };
  pagination: PaginationMeta;
}

/**
 * General Ledger — a READ-ONLY account statement derived entirely from journal
 * lines that affect the ledger (`je.isPosted = true`, which covers both POSTED
 * entries AND reversed originals — a reversed entry and its reversal both stay
 * in history and net to zero). Never writes accounting data. All arithmetic is
 * done in SQL
 * (no loading every line into Node), and the running balance is seeded with the
 * balance brought forward from earlier pages so it stays correct under
 * pagination.
 */
@Injectable()
export class GeneralLedgerService {
  constructor(
    @InjectRepository(JournalEntryLine)
    private readonly lineRepository: Repository<JournalEntryLine>,
    @InjectRepository(ChartOfAccount)
    private readonly accountRepository: Repository<ChartOfAccount>,
    @InjectRepository(FiscalYear)
    private readonly fiscalYearRepository: Repository<FiscalYear>,
    @InjectRepository(AccountingPeriod)
    private readonly periodRepository: Repository<AccountingPeriod>,
    private readonly dataSource: DataSource,
  ) {}

  async generate(
    query: GeneralLedgerQueryDto,
    branchScope: string[] | null = null,
  ): Promise<GeneralLedgerReport> {
    query.branchScope = branchScope;
    const account = await this.accountRepository.findOne({
      where: { id: query.accountId },
      withDeleted: true,
    });
    if (!account) {
      throw new NotFoundException('الحساب غير موجود');
    }

    const { from, to } = await this.resolveRange(query);

    // Opening: cumulative net of every posted movement BEFORE the range start.
    const openingNet = await this.openingNet(query, from);

    // Grand totals + count over the whole range (SQL aggregate — not per page).
    const totalsRow = await this.movementsQb(query, from, to)
      .select('COALESCE(SUM(l.debit), 0)', 'd')
      .addSelect('COALESCE(SUM(l.credit), 0)', 'c')
      .getRawOne<{ d: string; c: string }>();
    const totalDebit = round2(Number(totalsRow?.d ?? 0));
    const totalCredit = round2(Number(totalsRow?.c ?? 0));

    const total = await this.movementsQb(query, from, to).getCount();

    // Balance brought forward to the top of THIS page = opening + Σ(net) of all
    // rows ranked before the page's first row (same order, LIMIT = skip).
    const broughtForwardNet = await this.broughtForwardNet(
      query,
      from,
      to,
      openingNet,
    );

    const rows = await this.movementsQb(query, from, to)
      .select('je.id', 'journalEntryId')
      .addSelect('je.entryNumber', 'entryNumber')
      .addSelect('je.entryDate', 'entryDate')
      .addSelect('je.description', 'entryDescription')
      .addSelect('je.sourceType', 'sourceType')
      .addSelect('je.sourceId', 'sourceId')
      .addSelect('je.sourceNumber', 'sourceNumber')
      .addSelect('l.debit', 'debit')
      .addSelect('l.credit', 'credit')
      .addSelect('l.description', 'lineDescription')
      .addSelect('l.costCenterId', 'costCenterId')
      .addSelect("CONCAT(cc.code, ' - ', cc.name)", 'costCenterName')
      .leftJoin('cost_centers', 'cc', 'cc.id = l.cost_center_id')
      // The line's own party first, else the party any other line of the entry is tagged with.
      .addSelect(
        `COALESCE((SELECT c.name FROM customers c WHERE c.id = l.customer_id), (SELECT MAX(c2.name) FROM journal_entry_lines x JOIN customers c2 ON c2.id = x.customer_id WHERE x.journal_entry_id = je.id AND x.deleted_at IS NULL))`,
        'customerName',
      )
      .addSelect(
        `COALESCE((SELECT s.name FROM suppliers s WHERE s.id = l.supplier_id), (SELECT MAX(s2.name) FROM journal_entry_lines y JOIN suppliers s2 ON s2.id = y.supplier_id WHERE y.journal_entry_id = je.id AND y.deleted_at IS NULL))`,
        'supplierName',
      )
      .orderBy('je.entryDate', 'ASC')
      .addOrderBy('je.entryNumber', 'ASC')
      .addOrderBy('l.lineNumber', 'ASC')
      .offset(query.skip)
      .limit(query.perPage)
      .getRawMany<{
        journalEntryId: string;
        entryNumber: string | null;
        entryDate: string;
        entryDescription: string | null;
        sourceType: string;
        sourceId: string | null;
        sourceNumber: string | null;
        debit: string;
        credit: string;
        lineDescription: string | null;
        costCenterId: string | null;
        costCenterName: string | null;
        customerName: string | null;
        supplierName: string | null;
      }>();

    const running = runningBalances(
      broughtForwardNet,
      rows.map((r) => ({ debit: Number(r.debit), credit: Number(r.credit) })),
    );

    const movements: GeneralLedgerMovement[] = rows.map((r, i) => ({
      journalEntryId: r.journalEntryId,
      entryNumber: r.entryNumber,
      // a DATE column comes back as a JS Date (midnight local) → keep the calendar day, not an UTC timestamp
      date: ymd(r.entryDate),
      description: r.lineDescription || r.entryDescription,
      sourceType: r.sourceType,
      sourceId: r.sourceId ?? null,
      sourceNumber: r.sourceNumber,
      costCenterId: r.costCenterId ?? null,
      costCenterName: r.costCenterName ?? null,
      customerName: r.customerName ?? null,
      supplierName: r.supplierName ?? null,
      debit: round2(Number(r.debit)),
      credit: round2(Number(r.credit)),
      runningBalance: running[i].runningBalance,
      runningBalanceSide: running[i].runningBalanceSide,
    }));

    const closingNet = round2(openingNet + totalDebit - totalCredit);

    return {
      account: {
        id: account.id,
        code: account.accountCode,
        name: account.accountNameAr,
        accountType: account.accountType,
        accountNature: account.accountNature,
      },
      period: { from, to },
      openingBalance: { amount: round2(Math.abs(openingNet)), side: sideOf(openingNet) },
      movements,
      totals: {
        debit: totalDebit,
        credit: totalCredit,
        closingBalance: round2(Math.abs(closingNet)),
        closingBalanceSide: sideOf(closingNet),
      },
      pagination: buildPaginationMeta(total, query.page, query.perPage),
    };
  }

  // =========================================================
  // QUERY BUILDING
  // =========================================================
  /** Movements for the account inside [from, to], honouring branch/source. */
  private movementsQb(
    query: GeneralLedgerQueryDto,
    from: string,
    to: string,
  ): SelectQueryBuilder<JournalEntryLine> {
    const qb = this.lineRepository
      .createQueryBuilder('l')
      .innerJoin('l.journalEntry', 'je')
      .where('je.isPosted = :posted', { posted: true })
      .andWhere('l.accountId = :accountId', { accountId: query.accountId })
      .andWhere('je.entryDate >= :from', { from })
      .andWhere('je.entryDate <= :to', { to });

    if (query.branchId) {
      qb.andWhere('l.branchId = :branchId', { branchId: query.branchId });
    }
    applyBranchScope(qb, 'l.branchId', query.branchScope ?? null);
    if (query.costCenterId) {
      qb.andWhere('l.costCenterId = :costCenterId', { costCenterId: query.costCenterId });
    }
    this.applyPartyFilters(qb, query);
    // One source, or several separated by commas.
    const sourceTypes = (query.sourceType ?? '').split(',').map((v) => v.trim()).filter(Boolean);
    if (sourceTypes.length) {
      qb.andWhere('je.sourceType IN (:...sourceTypes)', { sourceTypes });
    }
    if (query.excludeReversed) {
      // Only pairs fully inside the range: a full reversal mirrors every line, so
      // the account's lines of the pair net to zero and the balances don't move.
      qb.andWhere(
        `NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reversal_of_journal_entry_id = je.id AND r.is_posted = 1 AND r.deleted_at IS NULL AND r.entry_date BETWEEN :from AND :to)`,
      ).andWhere(
        `NOT (je.reversalOfJournalEntryId IS NOT NULL AND EXISTS (SELECT 1 FROM journal_entries o WHERE o.id = je.reversalOfJournalEntryId AND o.is_posted = 1 AND o.entry_date BETWEEN :from AND :to))`,
      );
    }
    return qb;
  }

  /** Keep the lines of entries that touch the chosen customer / supplier (any line of the entry tagged with it). */
  private applyPartyFilters(qb: SelectQueryBuilder<JournalEntryLine>, query: GeneralLedgerQueryDto): void {
    if (query.customerId) {
      qb.andWhere(
        'EXISTS (SELECT 1 FROM journal_entry_lines pc WHERE pc.journal_entry_id = je.id AND pc.customer_id = :glCustomerId AND pc.deleted_at IS NULL)',
        { glCustomerId: query.customerId },
      );
    }
    if (query.supplierId) {
      qb.andWhere(
        'EXISTS (SELECT 1 FROM journal_entry_lines ps WHERE ps.journal_entry_id = je.id AND ps.supplier_id = :glSupplierId AND ps.deleted_at IS NULL)',
        { glSupplierId: query.supplierId },
      );
    }
  }

  /** Σdebit − Σcredit for the account across all posted lines before `from`. */
  private async openingNet(
    query: GeneralLedgerQueryDto,
    from: string,
  ): Promise<number> {
    const qb = this.lineRepository
      .createQueryBuilder('l')
      .innerJoin('l.journalEntry', 'je')
      .select('COALESCE(SUM(l.debit), 0)', 'd')
      .addSelect('COALESCE(SUM(l.credit), 0)', 'c')
      .where('je.isPosted = :posted', { posted: true })
      .andWhere('l.accountId = :accountId', { accountId: query.accountId })
      .andWhere('je.entryDate < :from', { from });

    if (query.branchId) {
      qb.andWhere('l.branchId = :branchId', { branchId: query.branchId });
    }
    applyBranchScope(qb, 'l.branchId', query.branchScope ?? null);
    // Filtered by center: the opening is that center's balance on the account.
    if (query.costCenterId) {
      qb.andWhere('l.costCenterId = :costCenterId', { costCenterId: query.costCenterId });
    }
    // A party filter narrows the opening too, so the running balance is that party's.
    this.applyPartyFilters(qb, query);

    const row = await qb.getRawOne<{ d: string; c: string }>();
    return round2(Number(row?.d ?? 0) - Number(row?.c ?? 0));
  }

  /**
   * openingNet + Σ(debit − credit) of the movements ranked before the requested
   * page (same ordering, LIMIT = skip). Keeps the running balance continuous
   * across pages instead of restarting at zero.
   */
  private async broughtForwardNet(
    query: GeneralLedgerQueryDto,
    from: string,
    to: string,
    openingNet: number,
  ): Promise<number> {
    if (query.skip <= 0) return openingNet;

    const inner = this.movementsQb(query, from, to)
      .select('l.debit', 'debit')
      .addSelect('l.credit', 'credit')
      .orderBy('je.entryDate', 'ASC')
      .addOrderBy('je.entryNumber', 'ASC')
      .addOrderBy('l.lineNumber', 'ASC')
      .limit(query.skip);

    const row = await this.dataSource
      .createQueryBuilder()
      .select('COALESCE(SUM(t.debit - t.credit), 0)', 'net')
      .from('(' + inner.getQuery() + ')', 't')
      .setParameters(inner.getParameters())
      .getRawOne<{ net: string }>();

    return round2(openingNet + Number(row?.net ?? 0));
  }

  private resolveRange(
    query: GeneralLedgerQueryDto,
  ): Promise<{ from: string; to: string }> {
    return resolveReportRange(
      this.fiscalYearRepository,
      this.periodRepository,
      query,
    );
  }
}

/** yyyy-mm-dd of a DATE value (mysql2 returns it as a local-midnight Date). */
function ymd(v: unknown): string {
  if (v instanceof Date) return `${v.getFullYear()}-${`${v.getMonth() + 1}`.padStart(2, '0')}-${`${v.getDate()}`.padStart(2, '0')}`;
  return String(v ?? '').slice(0, 10);
}
