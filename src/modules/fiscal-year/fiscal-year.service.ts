import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Not, Repository } from 'typeorm';
import { logFiscalStatus } from '../accounting-period/fiscal-status-log';
import { FiscalYear } from './entities/fiscal-year.entity';
import { Role } from '../role/entities/role.entity';
import { AccountingPeriod } from '../accounting-period/entities/accounting-period.entity';
import { AccountingPeriodGeneratorService } from '../accounting-period/services/accounting-period-generator.service';
import { CreateFiscalYearDto } from './dto/create-fiscal-year.dto';
import { UpdateFiscalYearDto } from './dto/update-fiscal-year.dto';
import { QueryFiscalYearDto } from './dto/query-fiscal-year.dto';
import { PaginatedResult } from '../../common/interfaces/api-response.interface';
import { paginate } from '../../common/utils/pagination.util';
import { FiscalYearClosingService } from './fiscal-year-closing.service';

/** Fiscal year enriched with its accounting-period counters. */
export interface FiscalYearWithStats extends FiscalYear {
  stats: {
    totalPeriods: number;
    closedPeriods: number;
    openPeriods: number;
  };
}

@Injectable()
export class FiscalYearService {
  constructor(
    @InjectRepository(FiscalYear)
    private readonly fiscalYearRepository: Repository<FiscalYear>,
    @InjectRepository(Role)
    private readonly roleRepository: Repository<Role>,
    @InjectRepository(AccountingPeriod)
    private readonly periodRepository: Repository<AccountingPeriod>,
    private readonly periodGenerator: AccountingPeriodGeneratorService,
    private readonly dataSource: DataSource,
    private readonly closing: FiscalYearClosingService,
  ) {}

  // =========================
  // CREATE (+ optional period generation, all in one transaction)
  // =========================
  async create(
    dto: CreateFiscalYearDto,
    actorId?: string,
  ): Promise<FiscalYear & { generatedPeriods: number }> {
    this.validateDateRange(dto.startDate, dto.endDate);
    await this.ensureCodeUnique(dto.code);
    await this.ensureNoOverlap(dto.startDate, dto.endDate);

    const { generateAccountingPeriods = true, ...payload } = dto;

    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(FiscalYear);
      const fiscalYear = await repo.save(
        repo.create({ ...payload, createdBy: actorId ?? null }),
      );

      let generatedPeriods = 0;
      if (generateAccountingPeriods) {
        const periods = await this.periodGenerator.generateForFiscalYear(
          fiscalYear,
          manager,
          actorId,
        );
        generatedPeriods = periods.length;
      }

      return Object.assign(fiscalYear, { generatedPeriods });
    });
  }

  // =========================
  // GENERATE PERIODS (manual, for a year that has none)
  // =========================
  async generatePeriods(
    id: string,
    actorId?: string,
  ): Promise<{ generatedPeriods: number }> {
    const fiscalYear = await this.getEntity(id);

    const existing = await this.periodRepository.count({
      where: { fiscalYearId: id },
    });
    if (existing > 0) {
      throw new ConflictException('لا يمكن إنشاء الفترات المحاسبية لأنها موجودة بالفعل');
    }

    return this.dataSource.transaction(async (manager) => {
      const periods = await this.periodGenerator.generateForFiscalYear(
        fiscalYear,
        manager,
        actorId,
      );
      return { generatedPeriods: periods.length };
    });
  }

  // =========================
  // LIST
  // =========================
  async findAll(query: QueryFiscalYearDto): Promise<PaginatedResult<FiscalYear>> {
    const qb = this.fiscalYearRepository.createQueryBuilder('fy');

    if (query.search) {
      qb.andWhere('(fy.name LIKE :s OR fy.code LIKE :s)', { s: `%${query.search}%` });
    }
    if (query.isCurrent !== undefined) {
      qb.andWhere('fy.isCurrent = :cur', { cur: query.isCurrent });
    }
    if (query.isClosed !== undefined) {
      qb.andWhere('fy.isClosed = :closed', { closed: query.isClosed });
    }

    const sortBy = query.sortBy ?? 'startDate';
    qb.orderBy(`fy.${sortBy}`, query.order);
    qb.skip(query.skip).take(query.perPage);

    const [items, total] = await qb.getManyAndCount();
    return paginate(items, total, query.page, query.perPage);
  }

  /** Detail view: the fiscal year plus its accounting-period counters. */
  async findOne(id: string): Promise<FiscalYearWithStats> {
    const fiscalYear = await this.getEntity(id);
    const [totalPeriods, closedPeriods] = await Promise.all([
      this.periodRepository.count({ where: { fiscalYearId: id } }),
      this.periodRepository.count({ where: { fiscalYearId: id, isClosed: true } }),
    ]);

    return Object.assign(fiscalYear, {
      stats: {
        totalPeriods,
        closedPeriods,
        openPeriods: totalPeriods - closedPeriods,
      },
    });
  }

  async findCurrent(): Promise<FiscalYear | null> {
    return this.fiscalYearRepository.findOne({ where: { isCurrent: true } });
  }

  async lookup(): Promise<{ id: string; name: string }[]> {
    const rows = await this.fiscalYearRepository.find({
      select: { id: true, name: true },
      order: { startDate: 'DESC' },
    });
    return rows.map((r) => ({ id: r.id, name: r.name }));
  }

  // =========================
  // UPDATE (only when open)
  // =========================
  async update(
    id: string,
    dto: UpdateFiscalYearDto,
    actorId?: string,
  ): Promise<FiscalYear> {
    const fiscalYear = await this.getEntity(id);
    if (fiscalYear.isClosed) {
      throw new BadRequestException('لا يمكن تعديل سنة مالية مغلقة');
    }

    const startDate = dto.startDate ?? fiscalYear.startDate;
    const endDate = dto.endDate ?? fiscalYear.endDate;
    this.validateDateRange(startDate, endDate);

    if (dto.code && dto.code !== fiscalYear.code) {
      await this.ensureCodeUnique(dto.code, id);
    }
    if (dto.startDate || dto.endDate) {
      await this.ensureNoOverlap(startDate, endDate, id);
    }

    // `generateAccountingPeriods` is a create-time flag, not a column.
    const { generateAccountingPeriods: _flag, ...payload } = dto;
    Object.assign(fiscalYear, payload, { updatedBy: actorId ?? null });
    return this.fiscalYearRepository.save(fiscalYear);
  }

  // =========================
  // DELETE (soft, only if unused & open)
  // =========================
  async remove(id: string, actorId?: string): Promise<void> {
    const fiscalYear = await this.getEntity(id);
    if (fiscalYear.isClosed) {
      throw new BadRequestException('لا يمكن حذف سنة مالية مغلقة');
    }
    if (await this.hasTransactions(id)) {
      throw new BadRequestException('لا يمكن حذف سنة مالية مستخدمة');
    }
    await this.fiscalYearRepository.update(id, { deletedBy: actorId ?? null });
    await this.fiscalYearRepository.softDelete(id);
  }

  // =========================
  // SET CURRENT (transaction)
  // =========================
  async setCurrent(id: string): Promise<FiscalYear> {
    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(FiscalYear);
      const fiscalYear = await repo.findOne({ where: { id } });
      if (!fiscalYear) {
        throw new NotFoundException('لم يتم العثور على السنة المالية');
      }
      if (fiscalYear.isClosed) {
        throw new BadRequestException('لا يمكن تعيين سنة مالية مغلقة كحالية');
      }

      // Demote every other current year, then promote this one.
      await repo.update({ isCurrent: true, id: Not(id) }, { isCurrent: false });
      fiscalYear.isCurrent = true;
      return repo.save(fiscalYear);
    });
  }

  // =========================
  // CLOSE
  // =========================
  async close(id: string, actorId?: string): Promise<FiscalYear> {
    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(FiscalYear);
      const fiscalYear = await repo.findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
      if (!fiscalYear) throw new NotFoundException('السنة المالية غير موجودة');
      if (fiscalYear.isClosed) {
        throw new BadRequestException('السنة المالية مغلقة بالفعل');
      }

      // A fiscal year can only close once every accounting period is closed.
      const openPeriods = await manager.getRepository(AccountingPeriod).count({
        where: { fiscalYearId: id, isClosed: false },
      });
      if (openPeriods > 0) {
        throw new BadRequestException(
          'لا يمكن إقفال السنة المالية قبل إقفال جميع الفترات المحاسبية',
        );
      }

      // Year-end closing entry: revenue & expenses → retained earnings (while still open).
      fiscalYear.closingJournalEntryId = await this.closing.postClosingEntry(fiscalYear, manager, actorId);
      fiscalYear.isClosed = true;
      fiscalYear.closedAt = new Date();
      fiscalYear.closedBy = actorId ?? null;
      const saved = await repo.save(fiscalYear);
      await logFiscalStatus(manager, { targetType: 'fiscal_year', targetId: id, fiscalYearId: id, action: 'closed', actorId });
      return saved;
    });
  }

  // =========================
  // REOPEN (admin only) — the closing entry is reversed
  // =========================
  async reopen(id: string, actorRoleId: string, reason: string, actorId?: string): Promise<FiscalYear> {
    await this.ensureAdmin(actorRoleId);
    if (!reason?.trim()) throw new BadRequestException('سبب إعادة الفتح مطلوب');
    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(FiscalYear);
      const fiscalYear = await repo.findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
      if (!fiscalYear) throw new NotFoundException('السنة المالية غير موجودة');
      if (!fiscalYear.isClosed) {
        throw new BadRequestException('السنة المالية مفتوحة بالفعل');
      }

      // The reason and who had closed it are kept in the log (QA M3).
      await logFiscalStatus(manager, {
        targetType: 'fiscal_year',
        targetId: id,
        fiscalYearId: id,
        action: 'reopened',
        reason,
        actorId,
        previousClosedBy: fiscalYear.closedBy,
        previousClosedAt: fiscalYear.closedAt,
      });
      fiscalYear.isClosed = false;
      fiscalYear.closedAt = null;
      fiscalYear.closedBy = null;
      await repo.save(fiscalYear);
      await this.closing.reverseClosingEntry(fiscalYear, manager, actorId);
      fiscalYear.closingJournalEntryId = null;
      return repo.save(fiscalYear);
    });
  }

  /**
   * Close / reopen history of the year and its periods, newest first, with user
   * names and (for reopens) the reason and who had closed it.
   */
  async statusLog(id: string) {
    await this.getEntity(id);
    const rows: {
      id: string;
      target_type: string;
      target_id: string;
      period_name: string | null;
      action: string;
      reason: string | null;
      created_at: Date;
      actor_name: string | null;
      previous_closed_at: Date | null;
      previous_closed_by_name: string | null;
    }[] = await this.dataSource.query(
      `SELECT l.id, l.target_type, l.target_id, p.name period_name, l.action, l.reason, l.created_at,
              a.full_name actor_name, l.previous_closed_at, c.full_name previous_closed_by_name
         FROM fiscal_status_logs l
         LEFT JOIN accounting_periods p ON l.target_type = 'accounting_period' AND p.id = l.target_id
         LEFT JOIN users a ON a.id = l.actor_id
         LEFT JOIN users c ON c.id = l.previous_closed_by
        WHERE l.fiscal_year_id = ? AND l.deleted_at IS NULL
        ORDER BY l.created_at DESC`,
      [id],
    );
    return rows.map((r) => ({
      id: r.id,
      targetType: r.target_type,
      targetId: r.target_id,
      periodName: r.period_name,
      action: r.action,
      reason: r.reason,
      at: r.created_at,
      actorName: r.actor_name,
      previousClosedAt: r.previous_closed_at,
      previousClosedByName: r.previous_closed_by_name,
    }));
  }

  /** What closing the year will post (or posted): balances, net income, blocking problems. */
  closingPreview(id: string) {
    return this.closing.preview(id);
  }

  // =========================================================
  // PRIVATE
  // =========================================================

  private async getEntity(id: string): Promise<FiscalYear> {
    const fiscalYear = await this.fiscalYearRepository.findOne({ where: { id } });
    if (!fiscalYear) {
      throw new NotFoundException('لم يتم العثور على السنة المالية');
    }
    return fiscalYear;
  }

  private validateDateRange(startDate: string, endDate: string): void {
    if (new Date(startDate).getTime() >= new Date(endDate).getTime()) {
      throw new BadRequestException('تاريخ البداية يجب أن يكون قبل تاريخ النهاية');
    }
  }

  private async ensureCodeUnique(code: string, ignoreId?: string): Promise<void> {
    const existing = await this.fiscalYearRepository.findOne({ where: { code } });
    if (existing && existing.id !== ignoreId) {
      throw new ConflictException('الكود مستخدم بالفعل');
    }
  }

  /** Reject any fiscal year whose range intersects [startDate, endDate]. */
  private async ensureNoOverlap(
    startDate: string,
    endDate: string,
    ignoreId?: string,
  ): Promise<void> {
    const qb = this.fiscalYearRepository
      .createQueryBuilder('fy')
      .where('fy.startDate <= :endDate AND fy.endDate >= :startDate', {
        startDate,
        endDate,
      });
    if (ignoreId) {
      qb.andWhere('fy.id != :id', { id: ignoreId });
    }
    if (await qb.getCount()) {
      throw new ConflictException('توجد سنة مالية تتداخل مع هذه الفترة');
    }
  }

  private async ensureAdmin(roleId: string): Promise<void> {
    const role = await this.roleRepository.findOne({ where: { id: roleId } });
    if (!role || role.code !== 'ADMIN') {
      throw new ForbiddenException('هذه العملية متاحة لمدير النظام فقط');
    }
  }

  /**
   * Placeholder hook — always false until transactional modules exist
   * (invoices, purchases, journal entries, inventory, vouchers).
   */
  private async hasTransactions(_fiscalYearId: string): Promise<boolean> {
    return Promise.resolve(false);
  }
}
