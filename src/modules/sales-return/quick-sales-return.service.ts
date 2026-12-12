import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { BranchScope, isWithinBranchScope } from '../../common/utils/branch-scope.util';
import { businessToday } from '../../common/utils/business-date.util';
import { AccountingPeriod } from '../accounting-period/entities/accounting-period.entity';
import { SalesInvoice } from '../sales-invoice/entities/sales-invoice.entity';
import { SalesInvoiceStatus, SalesPaymentType } from '../sales-invoice/enums/sales-invoice.enum';
import { QuickSalesReturnDto } from './dto/quick-sales-return.dto';
import { SalesReturn } from './entities/sales-return.entity';
import { SalesReturnService } from './sales-return.service';
import { SalesReturnPostingService } from './sales-return-posting.service';

/**
 * «مرتجع سريع» (counter return): a CASH invoice's return built and posted in one
 * call through the normal create + post engine. A failed post leaves no draft.
 * Credit invoices go through the regular returns screen.
 */
@Injectable()
export class QuickSalesReturnService {
  constructor(
    private readonly returns: SalesReturnService,
    private readonly posting: SalesReturnPostingService,
    private readonly dataSource: DataSource,
  ) {}

  async createAndPost(dto: QuickSalesReturnDto, actorId?: string, branchScope: BranchScope = null): Promise<SalesReturn> {
    const invoice = await this.dataSource.getRepository(SalesInvoice).findOne({ where: { id: dto.salesInvoiceId } });
    if (!invoice || !isWithinBranchScope(invoice.branchId, branchScope)) throw new NotFoundException('الفاتورة الأصلية غير موجودة');
    if (invoice.status !== SalesInvoiceStatus.POSTED) throw new BadRequestException('لا يمكن إنشاء مردود إلا من فاتورة مُرحّلة');
    if (invoice.paymentType !== SalesPaymentType.CASH) {
      throw new BadRequestException('المرتجع السريع للفواتير النقدية فقط — استخدم شاشة مردودات المبيعات لفواتير الآجل');
    }

    const returnDate = dto.returnDate ?? businessToday();
    if (returnDate < invoice.invoiceDate) throw new BadRequestException('تاريخ المرتجع قبل تاريخ الفاتورة');
    const period = await this.dataSource
      .getRepository(AccountingPeriod)
      .createQueryBuilder('p')
      .where('p.startDate <= :d AND p.endDate >= :d', { d: returnDate })
      .andWhere('p.isClosed = false')
      .getOne();
    if (!period) throw new BadRequestException('لا توجد فترة محاسبية مفتوحة تشمل تاريخ المرتجع');

    const draft = await this.returns.create(
      { ...dto, returnDate, fiscalYearId: period.fiscalYearId, accountingPeriodId: period.id },
      actorId,
      branchScope,
    );
    try {
      return await this.posting.post(draft.id, actorId, branchScope);
    } catch (err) {
      await this.returns.remove(draft.id, actorId, branchScope).catch(() => undefined);
      throw err;
    }
  }
}
