import { assertWholeQuantities } from '../unit/unit-quantity.check';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { BranchScope, applyBranchScope, isWithinBranchScope, resolveWriteBranch } from "../../common/utils/branch-scope.util";
import { Brackets, DataSource, In, Repository } from 'typeorm';
import { SalesReturn } from './entities/sales-return.entity';
import { SalesReturnItem } from './entities/sales-return-item.entity';
import { SalesReturnSettlement, SalesReturnStatus } from './enums/sales-return.enum';
import { QUICK_SALE_CUSTOMER_CODE } from '../sales-invoice/quick-sale.service';
import { CreateSalesReturnDto, SalesReturnItemDto } from './dto/create-sales-return.dto';
import { UpdateSalesReturnDto } from './dto/update-sales-return.dto';
import { ReturnableInvoiceQueryDto, SalesReturnQueryDto } from './dto/sales-return-query.dto';
import { SalesInvoice } from '../sales-invoice/entities/sales-invoice.entity';
import { SalesInvoiceItem } from '../sales-invoice/entities/sales-invoice-item.entity';
import { SalesInvoiceStatus, SalesLineType, SalesPaymentType } from '../sales-invoice/enums/sales-invoice.enum';
import { Treasury } from '../treasury/entities/treasury.entity';
import { BankAccount } from '../bank-account/entities/bank-account.entity';
import { SalesDeliveryItem } from '../sales-delivery/entities/sales-delivery-item.entity';
import { Product } from '../product/entities/product.entity';
import { SalesDeliveryStatus } from '../sales-delivery/enums/sales-delivery.enum';
import { ManufacturingOrder } from '../manufacturing/entities/manufacturing-order.entity';
import { round2 } from '../sales-invoice/sales-math';
import { Customer } from '../customer/entities/customer.entity';
import { Warehouse } from '../warehouse/entities/warehouse.entity';
import { Branch } from '../branch/entities/branch.entity';
import { FiscalYear } from '../fiscal-year/entities/fiscal-year.entity';
import { AccountingPeriod } from '../accounting-period/entities/accounting-period.entity';
import { User } from '../user/entities/user.entity';
import { paginate } from '../../common/utils/pagination.util';
import { PaginatedResult } from '../../common/interfaces/api-response.interface';

/** Where a cash return's refund leaves: GL account + the exact treasury / bank. */
export interface RefundSource {
  cashAccountId: string | null;
  treasuryId: string | null;
  bankAccountId: string | null;
}

export interface SalesReturnListItem {
  id: string;
  returnNumber: string | null;
  returnDate: string;
  invoiceNumber: string | null;
  customerId: string;
  customerName: string | null;
  totalAmount: number;
  status: SalesReturnStatus;
}

/** A returnable line of an invoice: sold vs already-returned vs remaining. */
export interface ReturnableLine {
  salesInvoiceItemId: string;
  productId: string;
  productCode: string | null;
  productName: string | null;
  unitName: string | null;
  lineType: string;
  /** Quantity on the invoice line. */
  invoicedQuantity: number;
  /** Quantity actually delivered (equals invoiced for lines that never ship through a delivery note). */
  deliveredQuantity: number;
  /** The returnable basis: delivered goods for stock lines, invoiced quantity otherwise. */
  soldQuantity: number;
  returnedQuantity: number;
  remainingQuantity: number;
  unitPrice: number;
  /** Manufacturing lines: quantity physically delivered to the customer (returning it puts it back in stock). */
  physicallyDeliveredQuantity?: number;
  /** Manufacturing lines: warehouse the item was delivered from (default return warehouse). */
  deliveredFromWarehouseId?: string | null;
  /** Manufacturing lines: quantity still owed to the customer (not delivered, not closed). */
  undeliveredQuantity?: number;
  /** Manufacturing lines: the production order of the line, when there is one. */
  manufacturingOrder?: { id: string; orderNumber: string | null; status: string; quantity: number } | null;
  /** True when returning undelivered quantity must say whether production stops or continues into stock. */
  needsManufacturingDecision?: boolean;
  /** Why nothing can be returned on this line right now (null = returnable). */
  blockedReason: string | null;
}

@Injectable()
export class SalesReturnService {
  constructor(
    @InjectRepository(SalesReturn)
    private readonly repository: Repository<SalesReturn>,
    @InjectRepository(SalesReturnItem)
    private readonly itemRepository: Repository<SalesReturnItem>,
    @InjectRepository(SalesInvoice)
    private readonly invoiceRepository: Repository<SalesInvoice>,
    @InjectRepository(SalesInvoiceItem)
    private readonly invoiceItemRepository: Repository<SalesInvoiceItem>,
    @InjectRepository(Customer)
    private readonly customerRepository: Repository<Customer>,
    @InjectRepository(Warehouse)
    private readonly warehouseRepository: Repository<Warehouse>,
    @InjectRepository(Branch)
    private readonly branchRepository: Repository<Branch>,
    @InjectRepository(FiscalYear)
    private readonly fiscalYearRepository: Repository<FiscalYear>,
    @InjectRepository(AccountingPeriod)
    private readonly periodRepository: Repository<AccountingPeriod>,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    private readonly dataSource: DataSource,
  ) {}

  /** The returnable lines of a POSTED invoice (sold − already returned). */
  async returnableItems(invoiceId: string): Promise<{ invoice: Record<string, unknown>; lines: ReturnableLine[] }> {
    const invoice = await this.invoiceRepository.findOne({
      where: { id: invoiceId },
      relations: { items: true },
      order: { items: { lineNumber: 'ASC' } },
    });
    if (!invoice) throw new NotFoundException('الفاتورة غير موجودة');
    if (invoice.status !== SalesInvoiceStatus.POSTED) {
      throw new BadRequestException('لا يمكن إنشاء مردود إلا من فاتورة مُرحّلة');
    }
    const returned = await this.returnedQtyByItem(invoice.items.map((i) => i.id));
    // Only DELIVERED goods are returnable. Manufacturing, service and
    // non-inventory lines never ship through a delivery note, so they fall back
    // to the invoiced quantity (they were "delivered" at invoicing).
    const delivered = await this.deliveredInfo(invoice);
    const ships = await this.shipsViaDeliveryByItem(invoice.items);
    const fromWarehouse = await this.deliveredWarehouseByItem(invoice.items.map((i) => i.id));
    const mfg = await this.manufacturingInfoByItem(invoice.items.filter((i) => i.lineType === SalesLineType.MANUFACTURING).map((i) => i.id));
    const lines: ReturnableLine[] = invoice.items.map((it) => {
      const returnedQty = returned.get(it.id) ?? 0;
      const shipsViaDelivery = ships.get(it.id) ?? false;
      const deliveredQty = shipsViaDelivery ? (delivered.get(it.id)?.qty ?? 0) : it.quantity;
      const basis = deliveredQty;
      const remaining = round3(basis - returnedQty);
      let blockedReason: string | null = null;
      if (shipsViaDelivery && deliveredQty <= 0) blockedReason = 'لم يُسلَّم بعد — المرتجع يُبنى على الكميات المُسلَّمة فقط';
      else if (remaining <= 0) blockedReason = 'تم إرجاع الكمية بالكامل';
      return {
        salesInvoiceItemId: it.id,
        productId: it.productId,
        productCode: it.productCode,
        productName: it.productName,
        unitName: it.unitName,
        lineType: it.lineType,
        invoicedQuantity: it.quantity,
        deliveredQuantity: round3(deliveredQty),
        soldQuantity: round3(basis),
        returnedQuantity: round3(returnedQty),
        remainingQuantity: remaining,
        unitPrice: it.unitPrice,
        // What the customer actually paid on this line (after discount, + VAT): a
        // return prorates these by qty ÷ invoiced qty — the screen estimates the same way.
        lineQuantity: it.quantity,
        lineNetBeforeTax: it.netBeforeTax,
        lineVatAmount: it.vatAmount,
        netUnitPrice: it.quantity ? Math.round((it.netBeforeTax / it.quantity) * 100) / 100 : it.unitPrice,
        blockedReason,
        ...(it.lineType === SalesLineType.MANUFACTURING
          ? {
              physicallyDeliveredQuantity: round3(delivered.get(it.id)?.qty ?? 0),
              deliveredFromWarehouseId: fromWarehouse.get(it.id) ?? null,
              undeliveredQuantity: mfg.get(it.id)?.open ?? 0,
              manufacturingOrder: mfg.get(it.id)?.order ?? null,
              needsManufacturingDecision:
                (mfg.get(it.id)?.open ?? 0) > 0 &&
                ['new', 'in_progress'].includes(mfg.get(it.id)?.order?.status ?? ''),
            }
          : {}),
      };
    });
    return {
      invoice: {
        id: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        customerId: invoice.customerId,
        // Shown on the return form as soon as the invoice is picked (a quick sale shows its walk-in name).
        customerName:
          invoice.walkInCustomerName ||
          (await this.customerRepository.findOne({ where: { id: invoice.customerId }, select: { id: true, name: true } }))?.name ||
          null,
        warehouseId: invoice.warehouseId,
        paymentType: invoice.paymentType,
        branchId: invoice.branchId,
        invoiceDate: invoice.invoiceDate,
        totalAmount: invoice.totalAmount,
        isQuickSale: invoice.isQuickSale,
        walkInCustomerMobile: invoice.walkInCustomerMobile,
        cashSplits: invoice.cashSplits,
        // Where the refund leaves by default (the invoice's own treasury / bank).
        refundSource: invoice.paymentType === SalesPaymentType.CASH ? this.defaultRefundSource(invoice) : null,
        // A cash invoice of a registered customer may be settled on the customer's balance.
        canSettleOnBalance: invoice.paymentType === SalesPaymentType.CASH && !(await this.isWalkInCustomer(invoice.customerId)),
      },
      lines,
    };
  }

  /**
   * Posted invoices a return can still be made against (search by number, customer
   * name / code / mobile, walk-in name / mobile, date). «Returnable» = some invoiced
   * quantity not yet returned; lines still waiting for delivery show their reason
   * on the returnable screen.
   */
  async returnableInvoices(query: ReturnableInvoiceQueryDto, branchScope: BranchScope = null) {
    const returnedSub = this.itemRepository
      .createQueryBuilder('ri')
      .innerJoin('ri.salesReturn', 'r')
      .select('COALESCE(SUM(ri.quantity), 0)')
      .innerJoin(SalesInvoiceItem, 'rii', 'rii.id = ri.salesInvoiceItemId')
      .where('rii.salesInvoiceId = i.id')
      .andWhere('r.status != :reversed');
    const qb = this.invoiceRepository
      .createQueryBuilder('i')
      .leftJoin(Customer, 'c', 'c.id = i.customerId')
      .where('i.status = :posted', { posted: SalesInvoiceStatus.POSTED })
      .andWhere(
        `(SELECT COALESCE(SUM(ii.quantity), 0) FROM sales_invoice_items ii WHERE ii.sales_invoice_id = i.id AND ii.deleted_at IS NULL) - (${returnedSub.getQuery()}) > 0.0005`,
      )
      .setParameter('reversed', SalesReturnStatus.REVERSED);
    applyBranchScope(qb, 'i.branchId', branchScope);
    if (query.search?.trim()) {
      const s = `%${query.search.trim()}%`;
      qb.andWhere(
        new Brackets((w) => {
          w.where('i.invoiceNumber LIKE :s', { s })
            .orWhere('i.walkInCustomerName LIKE :s', { s })
            .orWhere('i.walkInCustomerMobile LIKE :s', { s })
            .orWhere('c.name LIKE :s', { s })
            .orWhere('c.code LIKE :s', { s })
            .orWhere('c.mobile LIKE :s', { s });
        }),
      );
    }
    if (query.paymentType) qb.andWhere('i.paymentType = :pt', { pt: query.paymentType });
    if (query.quickOnly) qb.andWhere('i.isQuickSale = true');
    if (query.customerId) qb.andWhere('i.customerId = :cu', { cu: query.customerId });
    if (query.dateFrom) qb.andWhere('i.invoiceDate >= :df', { df: query.dateFrom });
    if (query.dateTo) qb.andWhere('i.invoiceDate <= :dt', { dt: query.dateTo });
    qb.select([
      'i.id AS id',
      'i.invoiceNumber AS invoiceNumber',
      "DATE_FORMAT(i.invoiceDate, '%Y-%m-%d') AS invoiceDate", // plain date — a raw DATE becomes a UTC timestamp (previous day in Cairo)
      'i.customerId AS customerId',
      'COALESCE(i.walkInCustomerName, c.name) AS customerName',
      'COALESCE(i.walkInCustomerMobile, c.mobile) AS customerMobile',
      'i.paymentType AS paymentType',
      'i.isQuickSale AS isQuickSale',
      'i.totalAmount AS totalAmount',
      'i.branchId AS branchId',
    ])
      .orderBy('i.invoiceDate', 'DESC')
      .addOrderBy('i.createdAt', 'DESC');
    const total = await qb.clone().select('COUNT(*)', 'cnt').orderBy().getRawOne<{ cnt: string }>();
    const rows = await qb.offset(query.skip).limit(query.perPage).getRawMany<Record<string, unknown>>();
    const items = rows.map((r) => ({
      id: r.id as string,
      invoiceNumber: (r.invoiceNumber as string | null) ?? null,
      invoiceDate: r.invoiceDate as string,
      customerId: r.customerId as string,
      customerName: (r.customerName as string | null) ?? null,
      customerMobile: (r.customerMobile as string | null) ?? null,
      paymentType: r.paymentType as SalesPaymentType,
      isQuickSale: !!Number(r.isQuickSale),
      totalAmount: Number(r.totalAmount) || 0,
      branchId: (r.branchId as string | null) ?? null,
    }));
    return paginate(items, Number(total?.cnt ?? 0), query.page, query.perPage);
  }

  /** The invoice's own collection account: its first cash split, else its cash account. */
  private defaultRefundSource(invoice: SalesInvoice): RefundSource {
    const first = invoice.cashSplits?.[0];
    if (first) {
      return { cashAccountId: first.cashAccountId, treasuryId: first.treasuryId ?? null, bankAccountId: first.bankAccountId ?? null };
    }
    return { cashAccountId: invoice.cashAccountId, treasuryId: null, bankAccountId: null };
  }

  /**
   * Where a CASH return's refund leaves: the treasury / bank picked on the return
   * (any active one — like the quick sale, it may belong to another branch), else
   * the invoice's own. Credit → none.
   */
  /**
   * The return's payment type + refund source. A cash invoice settled on the
   * customer's balance is booked as a CREDIT return (receivable credited, customer
   * statement credited, no cashbox) — refused for the walk-in quick-sale customer.
   */
  private async resolveSettlement(
    invoice: SalesInvoice,
    dto: { settlement?: SalesReturnSettlement; treasuryId?: string | null; bankAccountId?: string | null },
  ): Promise<RefundSource & { paymentType: SalesPaymentType }> {
    if (invoice.paymentType === SalesPaymentType.CASH && dto.settlement === SalesReturnSettlement.CUSTOMER_BALANCE) {
      if (dto.treasuryId || dto.bankAccountId) throw new BadRequestException('الخصم من رصيد العميل لا يحتاج خزنة أو حساباً بنكياً');
      if (await this.isWalkInCustomer(invoice.customerId)) {
        throw new BadRequestException('لا يمكن الخصم من رصيد عميل البيع السريع — المرتجع يُرد نقداً');
      }
      return { paymentType: SalesPaymentType.CREDIT, cashAccountId: null, treasuryId: null, bankAccountId: null };
    }
    return { paymentType: invoice.paymentType, ...(await this.resolveRefundSource(invoice, dto)) };
  }

  private async isWalkInCustomer(customerId: string): Promise<boolean> {
    const c = await this.customerRepository.findOne({ where: { id: customerId }, select: { id: true, code: true }, withDeleted: true });
    return c?.code === QUICK_SALE_CUSTOMER_CODE;
  }

  private async resolveRefundSource(
    invoice: SalesInvoice,
    dto: { treasuryId?: string | null; bankAccountId?: string | null },
  ): Promise<RefundSource> {
    if (invoice.paymentType !== SalesPaymentType.CASH) return { cashAccountId: null, treasuryId: null, bankAccountId: null };
    if (dto.treasuryId && dto.bankAccountId) throw new BadRequestException('اختر خزنة أو حساباً بنكياً واحداً لرد المبلغ');
    if (dto.treasuryId) {
      const t = await this.dataSource.getRepository(Treasury).findOne({ where: { id: dto.treasuryId } });
      if (!t) throw new NotFoundException('الخزنة غير موجودة');
      if (!t.isActive) throw new BadRequestException(`الخزنة «${t.name}» غير نشطة`);
      return { cashAccountId: t.accountId, treasuryId: t.id, bankAccountId: null };
    }
    if (dto.bankAccountId) {
      const b = await this.dataSource.getRepository(BankAccount).findOne({ where: { id: dto.bankAccountId } });
      if (!b) throw new NotFoundException('الحساب البنكي غير موجود');
      if (!b.isActive) throw new BadRequestException(`الحساب البنكي «${b.bankName}» غير نشط`);
      return { cashAccountId: b.accountId, treasuryId: null, bankAccountId: b.id };
    }
    return this.defaultRefundSource(invoice);
  }

  // =========================================================
  // CREATE / UPDATE / DELETE (DRAFT only)
  // =========================================================
  async create(
    dto: CreateSalesReturnDto,
    actorId?: string,
    branchScope: BranchScope = null,
  ): Promise<SalesReturn> {
    const invoice = await this.loadPostedInvoice(dto.salesInvoiceId);
    await this.assertPeriod(dto.fiscalYearId, dto.accountingPeriodId);
    const items = await this.buildItems(invoice, dto.items);
    const totals = this.sumTotals(items);

    const salesReturn = this.repository.create({
      returnNumber: null,
      returnDate: dto.returnDate,
      salesInvoiceId: invoice.id,
      invoiceNumber: invoice.invoiceNumber,
      customerId: invoice.customerId,
      // Header warehouse = where the stock lines go back; a service-only return has none.
      warehouseId: items.find((i) => i.warehouseId)?.warehouseId ?? invoice.warehouseId ?? null,
      // A branch-restricted user's documents are forced onto their own branch.
      branchId: resolveWriteBranch(branchScope, invoice.branchId),
      fiscalYearId: dto.fiscalYearId,
      accountingPeriodId: dto.accountingPeriodId,
      ...(await this.resolveSettlement(invoice, dto)),
      status: SalesReturnStatus.DRAFT,
      reason: dto.reason ?? null,
      notes: dto.notes ?? null,
      createdBy: actorId ?? null,
      items,
      ...totals,
    });
    return this.repository.save(salesReturn);
  }

  async update(
    id: string,
    dto: UpdateSalesReturnDto,
    actorId?: string,
    branchScope: BranchScope = null,
  ): Promise<SalesReturn> {
    const salesReturn = await this.getEditableDraft(id, branchScope);
    if (dto.returnDate) salesReturn.returnDate = dto.returnDate;
    if (dto.fiscalYearId) salesReturn.fiscalYearId = dto.fiscalYearId;
    if (dto.accountingPeriodId) salesReturn.accountingPeriodId = dto.accountingPeriodId;
    // A branch-restricted user cannot move a document to another branch.
    if (branchScope !== null) salesReturn.branchId = resolveWriteBranch(branchScope, salesReturn.branchId);
    if (dto.notes !== undefined) salesReturn.notes = dto.notes ?? null;
    if (dto.reason !== undefined) salesReturn.reason = dto.reason ?? null;
    await this.assertPeriod(salesReturn.fiscalYearId, salesReturn.accountingPeriodId);
    if (dto.settlement !== undefined || dto.treasuryId !== undefined || dto.bankAccountId !== undefined) {
      const invoice = await this.loadPostedInvoice(salesReturn.salesInvoiceId);
      // Keep the draft's current choice when only the cashbox changes.
      const settlement =
        dto.settlement ??
        (invoice.paymentType === SalesPaymentType.CASH && salesReturn.paymentType === SalesPaymentType.CREDIT
          ? SalesReturnSettlement.CUSTOMER_BALANCE
          : SalesReturnSettlement.REFUND);
      Object.assign(salesReturn, await this.resolveSettlement(invoice, { ...dto, settlement }));
    }

    return this.dataSource.transaction(async (manager) => {
      if (dto.items) {
        const invoice = await this.loadPostedInvoice(salesReturn.salesInvoiceId, id);
        await manager.delete(SalesReturnItem, { salesReturnId: id });
        const items = await this.buildItems(invoice, dto.items, id);
        const totals = this.sumTotals(items);
        salesReturn.items = items;
        Object.assign(salesReturn, totals);
      }
      salesReturn.updatedBy = actorId ?? null;
      return manager.getRepository(SalesReturn).save(salesReturn);
    });
  }

  async remove(id: string, actorId?: string, branchScope: BranchScope = null): Promise<void> {
    await this.getEditableDraft(id, branchScope);
    await this.repository.update(id, { deletedBy: actorId ?? null });
    await this.repository.softDelete(id);
  }

  // =========================================================
  // READ
  // =========================================================
  async findAll(
    query: SalesReturnQueryDto,
    branchScope: BranchScope = null,
  ): Promise<PaginatedResult<SalesReturnListItem>> {
    const qb = this.repository.createQueryBuilder('r');
    this.applyListFilters(qb, query, branchScope);
    qb.orderBy('r.returnDate', 'DESC').addOrderBy('r.createdAt', 'DESC').skip(query.skip).take(query.perPage);

    const [items, total] = await qb.getManyAndCount();
    const names = await this.nameMap(this.customerRepository, items.map((i) => i.customerId));
    const rows: SalesReturnListItem[] = items.map((r) => ({
      id: r.id,
      returnNumber: r.returnNumber,
      returnDate: r.returnDate,
      invoiceNumber: r.invoiceNumber,
      customerId: r.customerId,
      customerName: names.get(r.customerId) ?? null,
      totalAmount: r.totalAmount,
      status: r.status,
    }));
    return paginate(rows, total, query.page, query.perPage);
  }

  /** The list's filters, shared by the page query and the summary cards. */
  private applyListFilters(
    qb: ReturnType<Repository<SalesReturn>['createQueryBuilder']>,
    query: SalesReturnQueryDto,
    branchScope: BranchScope,
  ): void {
    // Branch-restricted users only ever see their own branch's documents.
    applyBranchScope(qb, 'r.branchId', branchScope);
    if (query.search) {
      qb.andWhere(
        new Brackets((w) => {
          w.where('r.returnNumber LIKE :s', { s: `%${query.search}%` })
            .orWhere('r.invoiceNumber LIKE :s', { s: `%${query.search}%` })
            .orWhere('EXISTS (SELECT 1 FROM customers sc WHERE sc.id = r.customer_id AND (sc.name LIKE :s OR sc.code LIKE :s OR sc.mobile LIKE :s))', { s: `%${query.search}%` });
        }),
      );
    }
    if (query.customerId) qb.andWhere('r.customerId = :cu', { cu: query.customerId });
    if (query.salesInvoiceId) qb.andWhere('r.salesInvoiceId = :si', { si: query.salesInvoiceId });
    if (query.fiscalYearId) qb.andWhere('r.fiscalYearId = :fy', { fy: query.fiscalYearId });
    if (query.status) qb.andWhere('r.status = :st', { st: query.status });
    if (query.dateFrom) qb.andWhere('r.returnDate >= :df', { df: query.dateFrom });
    if (query.dateTo) qb.andWhere('r.returnDate <= :dt', { dt: query.dateTo });
  }

  /**
   * Analysis cards for the sales-returns list, over EXACTLY the list's filters.
   * Money totals count posted returns only (drafts have no effect yet), unless
   * a status filter is applied — then they total that status.
   */
  async summary(query: SalesReturnQueryDto, branchScope: BranchScope = null) {
    const qb = this.repository.createQueryBuilder('r');
    this.applyListFilters(qb, query, branchScope);
    const basis = query.status ?? SalesReturnStatus.POSTED;
    const raw = await qb
      .select('COUNT(*)', 'cnt')
      .addSelect(`SUM(CASE WHEN r.status = 'draft' THEN 1 ELSE 0 END)`, 'drafts')
      .addSelect(`SUM(CASE WHEN r.status = 'posted' THEN 1 ELSE 0 END)`, 'posted')
      .addSelect(`SUM(CASE WHEN r.status = 'reversed' THEN 1 ELSE 0 END)`, 'reversed')
      .addSelect(`COALESCE(SUM(CASE WHEN r.status = :basis THEN r.taxableAmount ELSE 0 END), 0)`, 'taxable')
      .addSelect(`COALESCE(SUM(CASE WHEN r.status = :basis THEN r.vatAmount ELSE 0 END), 0)`, 'vat')
      .addSelect(`COALESCE(SUM(CASE WHEN r.status = :basis THEN r.totalAmount ELSE 0 END), 0)`, 'total')
      .setParameter('basis', basis)
      .getRawOne<Record<string, string | null>>();

    // Cost of the returned goods (quantity × original unit cost), goods lines
    // only, over the same filtered headers.
    const ids = qb.clone().select('r.id').orderBy();
    const costRaw = await this.repository.manager
      .createQueryBuilder(SalesReturnItem, 'it')
      .innerJoin(SalesReturn, 'h', 'h.id = it.salesReturnId')
      .select('COALESCE(SUM(it.quantity * it.costAtPost), 0)', 'cost')
      .where(`it.salesReturnId IN (${ids.getQuery()})`)
      .andWhere(`it.lineType <> 'service'`)
      .andWhere('h.status = :basis')
      .setParameters({ ...ids.getParameters(), basis })
      .getRawOne<Record<string, string | null>>();

    const n = (r: Record<string, string | null> | undefined, k: string) => Number(r?.[k] ?? 0) || 0;
    const total = round2(n(raw, 'total'));
    const basisCount = basis === SalesReturnStatus.POSTED ? n(raw, 'posted') : n(raw, 'cnt');
    return {
      basis,
      count: n(raw, 'cnt'),
      draftCount: n(raw, 'drafts'),
      postedCount: n(raw, 'posted'),
      reversedCount: n(raw, 'reversed'),
      taxableAmount: round2(n(raw, 'taxable')),
      vatAmount: round2(n(raw, 'vat')),
      totalAmount: total,
      totalCost: round2(n(costRaw, 'cost')),
      averageReturn: basisCount ? round2(total / basisCount) : 0,
    };
  }
  async findOne(id: string, branchScope: BranchScope = null): Promise<SalesReturn> {
    const r = await this.repository.findOne({
      where: { id },
      relations: { items: true },
      order: { items: { lineNumber: 'ASC' } },
    });
    if (!r || !isWithinBranchScope(r.branchId, branchScope)) {
      throw new NotFoundException('لم يتم العثور على مردود المبيعات');
    }
    return r;
  }

  async findOneDetailed(id: string, branchScope: BranchScope = null): Promise<Record<string, unknown>> {
    const r = await this.findOne(id, branchScope);
    const [customer, warehouse, branch, fiscalYear, period, users] = await Promise.all([
      this.customerRepository.findOne({ where: { id: r.customerId } }),
      r.warehouseId ? this.warehouseRepository.findOne({ where: { id: r.warehouseId } }) : null,
      r.branchId ? this.branchRepository.findOne({ where: { id: r.branchId } }) : null,
      this.fiscalYearRepository.findOne({ where: { id: r.fiscalYearId } }),
      this.periodRepository.findOne({ where: { id: r.accountingPeriodId } }),
      this.userNames([r.createdBy, r.postedBy, r.reversedBy]),
    ]);
    return {
      ...r,
      refundAccountName: await this.refundAccountName(r),
      customerName: customer?.name ?? null,
      warehouseName: warehouse?.name ?? null,
      branchName: branch?.name ?? null,
      fiscalYearName: fiscalYear?.name ?? null,
      accountingPeriodName: period?.name ?? null,
      createdByName: users.get(r.createdBy ?? '') ?? null,
      postedByName: users.get(r.postedBy ?? '') ?? null,
      reversedByName: users.get(r.reversedBy ?? '') ?? null,
    };
  }

  // =========================================================
  // HELPERS
  // =========================================================
  /** The treasury / bank name the refund leaves (shown on details + print). */
  private async refundAccountName(r: SalesReturn): Promise<string | null> {
    if (r.paymentType !== SalesPaymentType.CASH) return null;
    const banks = this.dataSource.getRepository(BankAccount);
    const bankName = (b: BankAccount | null) => (b ? (b.accountName ? `${b.bankName} — ${b.accountName}` : b.bankName) : null);
    if (r.bankAccountId) return bankName(await banks.findOne({ where: { id: r.bankAccountId }, withDeleted: true }));
    const t = await this.dataSource
      .getRepository(Treasury)
      .findOne({ where: r.treasuryId ? { id: r.treasuryId } : { accountId: r.cashAccountId ?? '' }, withDeleted: true });
    if (t || r.treasuryId) return t?.name ?? null;
    // Older return on a bank's GL account.
    return bankName(await banks.findOne({ where: { accountId: r.cashAccountId ?? '' }, withDeleted: true }));
  }

  /** Build return lines by prorating the original invoice line to the returned qty. */
  private async buildItems(
    invoice: SalesInvoice,
    dtos: SalesReturnItemDto[],
    excludeReturnId?: string,
  ): Promise<SalesReturnItem[]> {
    const itemById = new Map(invoice.items.map((i): [string, SalesInvoiceItem] => [i.id, i]));
    await assertWholeQuantities(
      this.dataSource.manager,
      dtos.map((d) => ({ ...itemById.get(d.salesInvoiceItemId), quantity: d.quantity })),
    );
    const alreadyReturned = await this.returnedQtyByItem(invoice.items.map((i) => i.id), excludeReturnId);
    const delivered = await this.deliveredInfo(invoice);
    const ships = await this.shipsViaDeliveryByItem(invoice.items);
    const fromWarehouse = await this.deliveredWarehouseByItem(invoice.items.map((i) => i.id));

    // Aggregate requested qty per invoice item to validate against remaining.
    const requested = new Map<string, number>();
    for (const d of dtos) requested.set(d.salesInvoiceItemId, round3((requested.get(d.salesInvoiceItemId) ?? 0) + d.quantity));

    return dtos.map((d, index) => {
      const src = itemById.get(d.salesInvoiceItemId);
      if (!src) throw new BadRequestException('أحد السطور لا يخص هذه الفاتورة');
      // Same rule as returnableItems(): stock goods → delivered qty; service /
      // manufacturing / non-inventory lines → the invoiced qty.
      const basis = ships.get(src.id) ? (delivered.get(src.id)?.qty ?? 0) : src.quantity;
      const remaining = round3(basis - (alreadyReturned.get(src.id) ?? 0));
      if (requested.get(src.id)! - remaining > 1e-6) {
        throw new BadRequestException(
          `الكمية المرتجعة من "${src.productName}" تتجاوز المُسلَّم المتبقي (${remaining})`,
        );
      }
      const soldQty = src.quantity || 1;
      const ratio = d.quantity / soldQty;

      const item = new SalesReturnItem();
      item.lineNumber = index + 1;
      item.salesInvoiceItemId = src.id;
      item.productId = src.productId;
      // Goods return to the warehouse the invoice line was sold from. A service /
      // non-inventory line never touches stock, so it needs no warehouse at all.
      const lineWarehouse = src.warehouseId ?? invoice.warehouseId ?? null;
      if (ships.get(src.id) && !lineWarehouse) {
        throw new BadRequestException(`لا يمكن تحديد مخزن لمرتجع الصنف "${src.productName}"`);
      }
      item.warehouseId = ships.get(src.id) ? lineWarehouse : null;
      item.unitId = src.unitId;
      item.lineType = src.lineType;
      item.productCode = src.productCode;
      item.productName = src.productName;
      item.unitName = src.unitName;
      item.quantity = d.quantity;
      item.unitPrice = src.unitPrice;
      item.discountType = src.discountType;
      item.discountValue = src.discountValue;
      item.discountAmount = round2(src.discountAmount * ratio);
      item.netBeforeTax = round2(src.netBeforeTax * ratio);
      item.vatRate = src.vatRate;
      item.vatAmount = round2(src.vatAmount * ratio);
      item.lineTotal = round2(item.netBeforeTax + item.vatAmount);
      // Cost basis comes from the delivery note (COGS is booked at delivery, not
      // at invoicing).
      item.costAtPost = ships.get(src.id) ? (delivered.get(src.id)?.unitCost ?? 0) : 0;
      if (src.lineType === SalesLineType.MANUFACTURING) {
        // A delivered manufactured item went through stock (produced in, delivered
        // out) — returning it puts it back at its delivery cost, into the warehouse
        // the user picks (default: the one it was delivered from).
        item.costAtPost = delivered.get(src.id)?.unitCost ?? 0;
        item.warehouseId = d.warehouseId ?? fromWarehouse.get(src.id) ?? null;
        item.manufacturingAction = d.manufacturingAction ?? null;
      }
      return item;
    });
  }

  /**
   * Which invoice lines physically ship through a delivery note (and are
   * therefore returnable only once delivered): STOCK lines of inventory-tracked
   * products. Service, manufacturing and non-inventory lines are "delivered" at
   * invoicing, so their whole invoiced quantity is returnable.
   */
  private async shipsViaDeliveryByItem(items: SalesInvoiceItem[]): Promise<Map<string, boolean>> {
    const productIds = [...new Set(items.map((i) => i.productId))];
    const products = productIds.length
      ? await this.dataSource.getRepository(Product).find({
          where: { id: In(productIds) },
          select: { id: true, trackInventory: true },
          withDeleted: true,
        })
      : [];
    const tracksInventory = new Map<string, boolean>(products.map((p) => [p.id, p.trackInventory]));
    return new Map<string, boolean>(
      items.map((i) => [i.id, i.lineType === SalesLineType.STOCK && (tracksInventory.get(i.productId) ?? true)]),
    );
  }

  /** Net delivered qty + weighted-average unit cost per invoice item (POSTED deliveries only). */
  /** Manufacturing lines: quantity still owed on the delivery order + the line's production order. */
  private async manufacturingInfoByItem(
    invoiceItemIds: string[],
  ): Promise<Map<string, { open: number; order: { id: string; orderNumber: string | null; status: string; quantity: number } | null }>> {
    const out = new Map<string, { open: number; order: { id: string; orderNumber: string | null; status: string; quantity: number } | null }>();
    if (!invoiceItemIds.length) return out;
    const rows = await this.dataSource
      .getRepository(SalesDeliveryItem)
      .createQueryBuilder('di')
      .innerJoin('di.salesDelivery', 'd')
      .leftJoin(ManufacturingOrder, 'mo', 'mo.id = di.manufacturingOrderId AND mo.deletedAt IS NULL')
      .select('di.salesInvoiceItemId', 'itemId')
      .addSelect('di.orderedQuantity - di.deliveredQuantity - di.cancelledQuantity', 'open')
      .addSelect('mo.id', 'moId')
      .addSelect('mo.orderNumber', 'moNumber')
      .addSelect('mo.status', 'moStatus')
      .addSelect('mo.quantity', 'moQty')
      .where('di.salesInvoiceItemId IN (:...ids)', { ids: invoiceItemIds })
      .andWhere('d.status <> :rev', { rev: SalesDeliveryStatus.REVERSED })
      .getRawMany<{ itemId: string; open: string; moId: string | null; moNumber: string | null; moStatus: string | null; moQty: string | null }>();
    for (const r of rows) {
      const cur = out.get(r.itemId) ?? { open: 0, order: null };
      cur.open = round3(cur.open + Math.max(0, Number(r.open) || 0));
      if (r.moId && !cur.order) cur.order = { id: r.moId, orderNumber: r.moNumber, status: r.moStatus ?? '', quantity: Number(r.moQty) || 0 };
      out.set(r.itemId, cur);
    }
    return out;
  }

  /** Warehouse each invoice line was delivered from (manufacturing lines' default return warehouse). */
  private async deliveredWarehouseByItem(invoiceItemIds: string[]): Promise<Map<string, string>> {
    if (!invoiceItemIds.length) return new Map();
    const rows = await this.dataSource
      .getRepository(SalesDeliveryItem)
      .createQueryBuilder('di')
      .innerJoin('di.salesDelivery', 'd')
      .select('di.salesInvoiceItemId', 'itemId')
      .addSelect('MAX(di.warehouseId)', 'warehouseId')
      .where('di.salesInvoiceItemId IN (:...ids)', { ids: invoiceItemIds })
      .andWhere('d.status <> :rev', { rev: SalesDeliveryStatus.REVERSED })
      .andWhere('di.warehouseId IS NOT NULL')
      .groupBy('di.salesInvoiceItemId')
      .getRawMany<{ itemId: string; warehouseId: string }>();
    return new Map(rows.map((r) => [r.itemId, r.warehouseId]));
  }

  /** Delivered qty + unit cost per invoice line. A quick sale was handed over at the
   *  counter: everything invoiced counts as delivered, at the cost it was issued at. */
  private async deliveredInfo(invoice: SalesInvoice): Promise<Map<string, { qty: number; unitCost: number }>> {
    if (invoice.isQuickSale) {
      return new Map(invoice.items.map((i): [string, { qty: number; unitCost: number }] => [i.id, { qty: Number(i.deliveredQuantity) || 0, unitCost: Number(i.costAtPost) || 0 }]));
    }
    return this.deliveredInfoByItem(invoice.items.map((i) => i.id));
  }

  private async deliveredInfoByItem(
    invoiceItemIds: string[],
  ): Promise<Map<string, { qty: number; unitCost: number }>> {
    if (!invoiceItemIds.length) return new Map();
    const rows = await this.dataSource
      .getRepository(SalesDeliveryItem)
      .createQueryBuilder('di')
      .innerJoin('di.salesDelivery', 'd')
      .select('di.salesInvoiceItemId', 'itemId')
      // Two delivery flows share the table: a fully POSTED note (quantity = what
      // shipped) and a per-line delivery ORDER whose header stays DRAFT while
      // lines are confirmed one by one (deliveredQuantity + actualDeliveryDate).
      .addSelect(
        `COALESCE(SUM(CASE
          WHEN d.status = :posted THEN di.quantity
          WHEN d.status = :draft THEN COALESCE(di.deliveredQuantity, 0)
          ELSE 0 END), 0)`,
        'qty',
      )
      .addSelect(`COALESCE(SUM(CASE WHEN d.status IN (:...live) THEN di.lineCost ELSE 0 END), 0)`, 'cost')
      .where('di.salesInvoiceItemId IN (:...ids)', { ids: invoiceItemIds })
      .setParameters({
        posted: SalesDeliveryStatus.POSTED,
        draft: SalesDeliveryStatus.DRAFT,
        live: [SalesDeliveryStatus.POSTED, SalesDeliveryStatus.DRAFT],
      })
      .groupBy('di.salesInvoiceItemId')
      .getRawMany<{ itemId: string; qty: string; cost: string }>();
    return new Map(
      rows.map((r): [string, { qty: number; unitCost: number }] => {
        const qty = Number(r.qty);
        const cost = Number(r.cost);
        return [r.itemId, { qty, unitCost: qty > 0 ? round2(cost / qty) : 0 }];
      }),
    );
  }

  private sumTotals(items: SalesReturnItem[]): {
    subtotal: number;
    discountAmount: number;
    taxableAmount: number;
    vatAmount: number;
    totalAmount: number;
  } {
    const subtotal = round2(items.reduce((s, i) => s + round2(i.quantity * i.unitPrice), 0));
    const discountAmount = round2(items.reduce((s, i) => s + i.discountAmount, 0));
    const taxableAmount = round2(items.reduce((s, i) => s + i.netBeforeTax, 0));
    const vatAmount = round2(items.reduce((s, i) => s + i.vatAmount, 0));
    const totalAmount = round2(taxableAmount + vatAmount);
    return { subtotal, discountAmount, taxableAmount, vatAmount, totalAmount };
  }

  private async returnedQtyByItem(
    invoiceItemIds: string[],
    excludeReturnId?: string,
  ): Promise<Map<string, number>> {
    if (!invoiceItemIds.length) return new Map();
    const qb = this.itemRepository
      .createQueryBuilder('ri')
      .innerJoin('ri.salesReturn', 'r')
      .select('ri.salesInvoiceItemId', 'itemId')
      .addSelect('COALESCE(SUM(ri.quantity), 0)', 'qty')
      .where('ri.salesInvoiceItemId IN (:...ids)', { ids: invoiceItemIds })
      .andWhere('r.status != :reversed', { reversed: SalesReturnStatus.REVERSED })
      .groupBy('ri.salesInvoiceItemId');
    if (excludeReturnId) qb.andWhere('r.id != :ex', { ex: excludeReturnId });
    const rows = await qb.getRawMany<{ itemId: string; qty: string }>();
    return new Map(rows.map((r): [string, number] => [r.itemId, Number(r.qty)]));
  }

  private async loadPostedInvoice(invoiceId: string, _excludeReturnId?: string): Promise<SalesInvoice> {
    const invoice = await this.invoiceRepository.findOne({
      where: { id: invoiceId },
      relations: { items: true },
      order: { items: { lineNumber: 'ASC' } },
    });
    if (!invoice) throw new NotFoundException('الفاتورة الأصلية غير موجودة');
    if (invoice.status !== SalesInvoiceStatus.POSTED) {
      throw new BadRequestException('لا يمكن إنشاء مردود إلا من فاتورة مُرحّلة');
    }
    return invoice;
  }

  private async getEditableDraft(id: string, branchScope: BranchScope = null): Promise<SalesReturn> {
    const r = await this.findOne(id, branchScope);
    if (r.status !== SalesReturnStatus.DRAFT) {
      throw new BadRequestException('لا يمكن تعديل أو حذف مردود مُرحّل — استخدم العكس');
    }
    return r;
  }

  private async assertPeriod(fiscalYearId: string, periodId: string): Promise<void> {
    const period = await this.periodRepository.findOne({ where: { id: periodId } });
    if (!period) throw new NotFoundException('الفترة المحاسبية غير موجودة');
    if (period.fiscalYearId !== fiscalYearId) {
      throw new BadRequestException('الفترة المحاسبية لا تتبع السنة المالية المختارة');
    }
  }

  private async nameMap<T extends { id: string; name: string }>(
    repo: Repository<T>,
    ids: string[],
  ): Promise<Map<string, string>> {
    const unique = [...new Set(ids.filter(Boolean))];
    if (!unique.length) return new Map();
    const rows = await repo.find({ where: { id: In(unique) } as never });
    return new Map(rows.map((r): [string, string] => [r.id, r.name]));
  }

  private async userNames(ids: Array<string | null | undefined>): Promise<Map<string, string>> {
    const unique = [...new Set(ids.filter((v): v is string => !!v))];
    if (!unique.length) return new Map();
    const users = await this.userRepository.find({ where: { id: In(unique) } });
    return new Map(users.map((u): [string, string] => [u.id, u.fullName]));
  }
}

function round3(v: number): number {
  return Math.round((v + Number.EPSILON) * 1000) / 1000;
}
