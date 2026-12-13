import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AccountingPeriod } from './entities/accounting-period.entity';
import { UpdateAccountingPeriodDto } from './dto/update-accounting-period.dto';
import { logFiscalStatus } from './fiscal-status-log';

@Injectable()
export class AccountingPeriodService {
  constructor(
    @InjectRepository(AccountingPeriod)
    private readonly periodRepository: Repository<AccountingPeriod>,
  ) {}

  /** All periods of a fiscal year, ordered by period number. */
  findByFiscalYear(fiscalYearId: string): Promise<AccountingPeriod[]> {
    return this.periodRepository.find({
      where: { fiscalYearId },
      order: { periodNumber: 'ASC' },
    });
  }

  async findOne(id: string): Promise<AccountingPeriod> {
    const period = await this.periodRepository.findOne({ where: { id } });
    if (!period) {
      throw new NotFoundException('لم يتم العثور على الفترة المحاسبية');
    }
    return period;
  }

  /** Edit is only allowed while the period is open. */
  async update(
    id: string,
    dto: UpdateAccountingPeriodDto,
    actorId?: string,
  ): Promise<AccountingPeriod> {
    const period = await this.findOne(id);
    if (period.isClosed) {
      throw new BadRequestException('لا يمكن تعديل فترة محاسبية مغلقة');
    }

    const startDate = dto.startDate ?? period.startDate;
    const endDate = dto.endDate ?? period.endDate;
    if (new Date(startDate).getTime() > new Date(endDate).getTime()) {
      throw new BadRequestException('تاريخ البداية يجب أن يكون قبل تاريخ النهاية');
    }

    Object.assign(period, dto, { updatedBy: actorId ?? null });
    return this.periodRepository.save(period);
  }

  async close(id: string, actorId?: string): Promise<AccountingPeriod> {
    return this.periodRepository.manager.transaction(async (manager) => {
      const repo = manager.getRepository(AccountingPeriod);
      const period = await repo.findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
      if (!period) throw new NotFoundException('لم يتم العثور على الفترة المحاسبية');
      if (period.isClosed) {
        throw new BadRequestException('الفترة المحاسبية مغلقة بالفعل');
      }
      period.isClosed = true;
      period.closedAt = new Date();
      period.closedBy = actorId ?? null;
      const saved = await repo.save(period);
      await logFiscalStatus(manager, {
        targetType: 'accounting_period',
        targetId: id,
        fiscalYearId: period.fiscalYearId,
        action: 'closed',
        actorId,
      });
      return saved;
    });
  }

  /**
   * Reopen a closed period. The reason is mandatory and logged with who had
   * closed it (QA M3); a period of a CLOSED year stays closed — reopen the year first.
   */
  async reopen(id: string, reason: string, actorId?: string): Promise<AccountingPeriod> {
    return this.periodRepository.manager.transaction(async (manager) => {
      const repo = manager.getRepository(AccountingPeriod);
      const period = await repo.findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
      if (!period) throw new NotFoundException('لم يتم العثور على الفترة المحاسبية');
      if (!period.isClosed) {
        throw new BadRequestException('الفترة المحاسبية مفتوحة بالفعل');
      }
      const [year]: { is_closed: number | string }[] = await manager.query(
        'SELECT is_closed FROM fiscal_years WHERE id = ?',
        [period.fiscalYearId],
      );
      if (year && Number(year.is_closed) === 1) {
        throw new BadRequestException('لا يمكن إعادة فتح فترة في سنة مالية مغلقة — أعد فتح السنة المالية أولاً');
      }
      if (!reason?.trim()) throw new BadRequestException('سبب إعادة الفتح مطلوب');

      await logFiscalStatus(manager, {
        targetType: 'accounting_period',
        targetId: id,
        fiscalYearId: period.fiscalYearId,
        action: 'reopened',
        reason,
        actorId,
        previousClosedBy: period.closedBy,
        previousClosedAt: period.closedAt,
      });
      period.isClosed = false;
      period.closedAt = null;
      period.closedBy = null;
      period.updatedBy = actorId ?? null;
      return repo.save(period);
    });
  }
}
