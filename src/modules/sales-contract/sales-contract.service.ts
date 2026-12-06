import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource, EntityManager, In, Not } from 'typeorm';
import { BranchScope, applyBranchScope, isWithinBranchScope } from '../../common/utils/branch-scope.util';
import { businessToday } from '../../common/utils/business-date.util';
import { paginate } from '../../common/utils/pagination.util';
import { SequenceService } from '../sequence/sequence.service';
import { SalesInvoice } from '../sales-invoice/entities/sales-invoice.entity';
import { SalesInvoiceItem } from '../sales-invoice/entities/sales-invoice-item.entity';
import { SalesInvoiceStatus, SalesLineType } from '../sales-invoice/enums/sales-invoice.enum';
import { SalesReturn } from '../sales-return/entities/sales-return.entity';
import { SalesReturnItem } from '../sales-return/entities/sales-return-item.entity';
import { SalesReturnStatus } from '../sales-return/enums/sales-return.enum';
import { ManufacturingOrder } from '../manufacturing/entities/manufacturing-order.entity';
import { ManufacturingOrderStatus } from '../manufacturing/enums/manufacturing.enum';
import { Product } from '../product/entities/product.entity';
import { ProductCategory } from '../product-category/entities/product-category.entity';
import { Customer } from '../customer/entities/customer.entity';
import { FiscalYear } from '../fiscal-year/entities/fiscal-year.entity';
import { User } from '../user/entities/user.entity';
import { SalesContract } from './entities/sales-contract.entity';
import { SalesContractItem } from './entities/sales-contract-item.entity';
import { SalesContractItemVersion } from './entities/sales-contract-item-version.entity';
import { SalesContractEvent } from './entities/sales-contract-event.entity';
import { SpecTemplate } from './entities/spec-template.entity';
import {
  CancelContractDto,
  ContractQueryDto,
  CreateContractDto,
  SaveSpecDto,
  UpdateContractDto,
} from './dto/sales-contract.dto';
import { ContractEventAction, ContractStatus, EDITABLE_STATUSES, SpecVersionStatus } from './sales-contract.enum';
import { SpecFieldDef, cleanSpecValues, missingRequired, prefillFromInvoiceLine } from './spec-values.util';

const round2 = (v: number) => Math.round(v * 100) / 100;
const round3 = (v: number) => Math.round(v * 1000) / 1000;
const EPS = 1e-6;
const STARTED = [ManufacturingOrderStatus.IN_PROGRESS, ManufacturingOrderStatus.PRODUCED, ManufacturingOrderStatus.DONE];

export interface ContractableLine {
  salesInvoiceItemId: string;
  lineNumber: number;
  productId: string;
  productCode: string | null;
  productName: string | null;
  unitName: string | null;
  quantity: number;
  returnedQuantity: number;
  contractedQuantity: number;
  remainingQuantity: number;
  unitPrice: number;
  dimensions: string | null;
  color: string | null;
  material: string | null;
  specifications: string | null;
  defaultTemplateId: string | null;
  manufacturingOrders: { id: string; orderNumber: string | null; status: string }[];
}

/**
 * Contracts & Custom Orders — an ADD-ON to posted sales invoices.
 *
 * It only READS invoices, returns and manufacturing orders: no existing flow
 * (posting, reversal, returns, production, deliveries, accounting) is checked,
 * blocked or changed by a contract. Conflicts appear as warnings on the contract.
 */
@Injectable()
export class SalesContractService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly sequences: SequenceService,
  ) {}

  // ─────────────────────────────── templates ───────────────────────────────

  async templates(): Promise<SpecTemplate[]> {
    const rows = await this.dataSource.getRepository(SpecTemplate).find({
      where: { isActive: true },
      relations: { fields: true },
      order: { isDefault: 'DESC', nameAr: 'ASC' },
    });
    for (const t of rows) t.fields.sort((a, b) => a.sortOrder - b.sortOrder);
    return rows;
  }

  private async template(id: string, manager: EntityManager): Promise<SpecTemplate> {
    const t = await manager.getRepository(SpecTemplate).findOne({ where: { id, isActive: true }, relations: { fields: true } });
    if (!t) throw new BadRequestException('قالب المواصفات غير موجود أو غير نشط');
    t.fields.sort((a, b) => a.sortOrder - b.sortOrder);
    return t;
  }

  private snapshot(t: SpecTemplate): SpecFieldDef[] {
    return t.fields.map((f) => ({
      key: f.fieldKey,
      labelAr: f.labelAr,
      labelEn: f.labelEn,
      type: f.fieldType,
      required: f.required,
      options: f.options ?? null,
      unit: f.unit,
      validation: f.validation ?? null,
    }));
  }

  /** Default template per product: its category (or the nearest parent with one), else the default template. */
  private async defaultTemplates(productIds: string[], manager: EntityManager): Promise<Map<string, string | null>> {
    const out = new Map<string, string | null>();
    if (!productIds.length) return out;
    const templates = await manager.getRepository(SpecTemplate).find({ where: { isActive: true } });
    const byCategory = new Map(templates.filter((t) => t.categoryId).map((t) => [t.categoryId!, t.id]));
    const fallback = templates.find((t) => t.isDefault)?.id ?? templates[0]?.id ?? null;
    const products = await manager.getRepository(Product).find({ where: { id: In(productIds) }, select: { id: true, categoryId: true } });
    const categories = await manager.getRepository(ProductCategory).find({ select: { id: true, parentId: true }, withDeleted: true });
    const parentOf = new Map(categories.map((c) => [c.id, c.parentId]));
    for (const p of products) {
      let cat: string | null | undefined = p.categoryId;
      let found: string | null = null;
      for (let guard = 0; cat && guard < 20 && !found; guard++) {
        found = byCategory.get(cat) ?? null;
        cat = parentOf.get(cat);
      }
      out.set(p.id, found ?? fallback);
    }
    return out;
  }

  // ─────────────────────────────── contractable lines ───────────────────────────────

  private async loadInvoice(id: string, scope: BranchScope, manager: EntityManager, lock = false): Promise<SalesInvoice> {
    const invoice = await manager.getRepository(SalesInvoice).findOne({
      where: { id },
      ...(lock ? { lock: { mode: 'pessimistic_write' as const } } : {}),
    });
    if (!invoice || !isWithinBranchScope(invoice.branchId, scope)) throw new NotFoundException('لم يتم العثور على الفاتورة');
    invoice.items = await manager.getRepository(SalesInvoiceItem).find({ where: { salesInvoiceId: id }, order: { lineNumber: 'ASC' } });
    return invoice;
  }

  /** Posted-return quantity per invoice line. */
  private async returnedByLine(itemIds: string[], manager: EntityManager): Promise<Map<string, number>> {
    if (!itemIds.length) return new Map();
    const rows: { itemId: string; qty: string }[] = await manager
      .getRepository(SalesReturnItem)
      .createQueryBuilder('ri')
      .innerJoin(SalesReturn, 'r', 'r.id = ri.salesReturnId AND r.deletedAt IS NULL')
      .select('ri.salesInvoiceItemId', 'itemId')
      .addSelect('SUM(ri.quantity)', 'qty')
      .where('ri.salesInvoiceItemId IN (:...ids)', { ids: itemIds })
      .andWhere('r.status = :s', { s: SalesReturnStatus.POSTED })
      .andWhere('ri.deletedAt IS NULL')
      .groupBy('ri.salesInvoiceItemId')
      .getRawMany();
    return new Map(rows.map((r) => [r.itemId, Number(r.qty) || 0]));
  }

  /** Quantity already in non-cancelled contracts per invoice line (optionally excluding one contract). */
  private async contractedByLine(itemIds: string[], manager: EntityManager, excludeContractId?: string): Promise<Map<string, number>> {
    if (!itemIds.length) return new Map();
    const qb = manager
      .getRepository(SalesContractItem)
      .createQueryBuilder('ci')
      .innerJoin(SalesContract, 'c', 'c.id = ci.contractId AND c.deletedAt IS NULL')
      .select('ci.salesInvoiceItemId', 'itemId')
      .addSelect('SUM(ci.quantity)', 'qty')
      .where('ci.salesInvoiceItemId IN (:...ids)', { ids: itemIds })
      .andWhere('c.status <> :cancelled', { cancelled: ContractStatus.CANCELLED })
      .andWhere('ci.deletedAt IS NULL')
      .groupBy('ci.salesInvoiceItemId');
    if (excludeContractId) qb.andWhere('c.id <> :ex', { ex: excludeContractId });
    const rows: { itemId: string; qty: string }[] = await qb.getRawMany();
    return new Map(rows.map((r) => [r.itemId, Number(r.qty) || 0]));
  }

  private async ordersByLine(itemIds: string[], manager: EntityManager): Promise<Map<string, ManufacturingOrder[]>> {
    const out = new Map<string, ManufacturingOrder[]>();
    if (!itemIds.length) return out;
    const orders = await manager.getRepository(ManufacturingOrder).find({
      where: { salesInvoiceItemId: In(itemIds), status: Not(ManufacturingOrderStatus.CANCELLED) },
      order: { createdAt: 'ASC' },
    });
    for (const o of orders) out.set(o.salesInvoiceItemId!, [...(out.get(o.salesInvoiceItemId!) ?? []), o]);
    return out;
  }

  private async contractableLinesOf(invoice: SalesInvoice, manager: EntityManager): Promise<ContractableLine[]> {
    const lines = invoice.items.filter((i) => i.lineType === SalesLineType.MANUFACTURING);
    const ids = lines.map((l) => l.id);
    const [returned, contracted, orders, templates] = await Promise.all([
      this.returnedByLine(ids, manager),
      this.contractedByLine(ids, manager),
      this.ordersByLine(ids, manager),
      this.defaultTemplates([...new Set(lines.map((l) => l.productId))], manager),
    ]);
    return lines.map((l) => {
      const ret = round3(returned.get(l.id) ?? 0);
      const con = round3(contracted.get(l.id) ?? 0);
      return {
        salesInvoiceItemId: l.id,
        lineNumber: l.lineNumber,
        productId: l.productId,
        productCode: l.productCode,
        productName: l.productName,
        unitName: l.unitName,
        quantity: Number(l.quantity),
        returnedQuantity: ret,
        contractedQuantity: con,
        remainingQuantity: Math.max(0, round3(Number(l.quantity) - ret - con)),
        unitPrice: Number(l.unitPrice),
        dimensions: l.dimensions,
        color: l.color,
        material: l.material,
        specifications: l.specifications,
        defaultTemplateId: templates.get(l.productId) ?? null,
        manufacturingOrders: (orders.get(l.id) ?? []).map((o) => ({ id: o.id, orderNumber: o.orderNumber, status: o.status })),
      };
    });
  }

  /** What the creation wizard needs: the invoice header + its made-to-order lines and their remaining quantities. */
  async contractable(invoiceId: string, scope: BranchScope) {
    const manager = this.dataSource.manager;
    const invoice = await this.loadInvoice(invoiceId, scope, manager);
    const customer = await manager.getRepository(Customer).findOne({ where: { id: invoice.customerId }, withDeleted: true });
    const lines = await this.contractableLinesOf(invoice, manager);
    let blockedReason: string | null = null;
    if (invoice.status !== SalesInvoiceStatus.POSTED) blockedReason = 'العقد يُنشأ من فاتورة مُرحّلة فقط';
    else if (!lines.length) blockedReason = 'لا توجد في الفاتورة أصناف تصنيع (تفصيل)';
    else if (!lines.some((l) => l.remainingQuantity > EPS)) blockedReason = 'تم التعاقد على كل كميات أصناف التصنيع في هذه الفاتورة';
    return {
      invoice: {
        id: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        invoiceDate: invoice.invoiceDate,
        status: invoice.status,
        customerId: invoice.customerId,
        customerName: customer?.name ?? null,
        branchId: invoice.branchId,
      },
      lines,
      blockedReason,
    };
  }

  // ─────────────────────────────── create ───────────────────────────────

  async create(dto: CreateContractDto, actorId: string | undefined, scope: BranchScope): Promise<SalesContract> {
    const id = await this.dataSource.transaction(async (manager) => {
      // Serialise contract creation per invoice (two users contracting the same
      // line at once). Only a row lock — the invoice itself is not modified.
      const invoice = await this.loadInvoice(dto.salesInvoiceId, scope, manager, true);
      if (invoice.status !== SalesInvoiceStatus.POSTED) throw new BadRequestException('العقد يُنشأ من فاتورة مُرحّلة فقط');

      const lines = await this.contractableLinesOf(invoice, manager);
      const byId = new Map(lines.map((l) => [l.salesInvoiceItemId, l]));
      const requested = new Map<string, number>();
      for (const it of dto.items) {
        const line = byId.get(it.salesInvoiceItemId);
        if (!line) throw new BadRequestException('أحد الأصناف ليس صنف تصنيع في هذه الفاتورة');
        requested.set(it.salesInvoiceItemId, round3((requested.get(it.salesInvoiceItemId) ?? 0) + it.quantity));
      }
      for (const [itemId, qty] of requested) {
        const line = byId.get(itemId)!;
        if (qty - line.remainingQuantity > EPS) {
          throw new BadRequestException(
            `كمية «${line.productName ?? ''}» (${qty}) أكبر من المتبقي للتعاقد (${line.remainingQuantity}) — الفاتورة ${line.quantity}، مُرتجع ${line.returnedQuantity}، في عقود أخرى ${line.contractedQuantity}`,
          );
        }
      }

      const fiscalYear = await manager.getRepository(FiscalYear).findOne({ where: { id: invoice.fiscalYearId } });
      if (!fiscalYear) throw new BadRequestException('السنة المالية للفاتورة غير موجودة');
      const contractNumber = await this.sequences.nextDocumentNumber('CT', fiscalYear, manager);
      const customer = await manager.getRepository(Customer).findOne({ where: { id: invoice.customerId }, withDeleted: true });

      const contract = await manager.getRepository(SalesContract).save(
        manager.getRepository(SalesContract).create({
          contractNumber,
          salesInvoiceId: invoice.id,
          invoiceNumber: invoice.invoiceNumber,
          invoiceDate: invoice.invoiceDate,
          customerId: invoice.customerId,
          customerName: customer?.name ?? null,
          branchId: invoice.branchId,
          fiscalYearId: invoice.fiscalYearId,
          contractDate: businessToday(),
          expectedDeliveryDate: dto.expectedDeliveryDate ?? null,
          status: ContractStatus.DRAFT,
          revision: 1,
          notes: dto.notes?.trim() || null,
          internalNotes: dto.internalNotes?.trim() || null,
          createdBy: actorId ?? null,
        }),
      );

      const invoiceLines = new Map(invoice.items.map((i) => [i.id, i]));
      let lineNumber = 0;
      for (const it of dto.items) {
        const src = invoiceLines.get(it.salesInvoiceItemId)!;
        const templateId = it.templateId ?? byId.get(it.salesInvoiceItemId)!.defaultTemplateId;
        const template = templateId ? await this.template(templateId, manager) : null;
        const fields = template ? this.snapshot(template) : [];
        const values = { ...prefillFromInvoiceLine(fields, src), ...cleanSpecValues(fields, it.values) };
        const item = await manager.getRepository(SalesContractItem).save(
          manager.getRepository(SalesContractItem).create({
            contractId: contract.id,
            lineNumber: ++lineNumber,
            salesInvoiceItemId: src.id,
            productId: src.productId,
            productCode: src.productCode,
            productName: src.productName,
            unitName: src.unitName,
            description: it.description?.trim() || src.productName,
            quantity: round3(it.quantity),
            unitPrice: Number(src.unitPrice),
            lineNet: Number(src.quantity) ? round2((Number(src.netBeforeTax) * it.quantity) / Number(src.quantity)) : 0,
            templateId: template?.id ?? null,
          }),
        );
        const version = await manager.getRepository(SalesContractItemVersion).save(
          manager.getRepository(SalesContractItemVersion).create({
            contractItemId: item.id,
            versionNo: 1,
            status: SpecVersionStatus.DRAFT,
            templateId: template?.id ?? null,
            templateName: template?.nameAr ?? null,
            fields,
            values,
            createdBy: actorId ?? null,
          }),
        );
        await manager.update(SalesContractItem, item.id, { currentVersionId: version.id });
      }
      await this.event(manager, contract.id, ContractEventAction.CREATED, actorId, {
        toStatus: ContractStatus.DRAFT,
        note: `من الفاتورة ${invoice.invoiceNumber ?? ''}`,
      });
      return contract.id;
    });
    return this.findEntity(id, scope);
  }

  // ─────────────────────────────── read ───────────────────────────────

  async findAll(q: ContractQueryDto, scope: BranchScope) {
    const qb = this.dataSource.getRepository(SalesContract).createQueryBuilder('c');
    applyBranchScope(qb, 'c.branchId', scope);
    if (q.status) qb.andWhere('c.status = :status', { status: q.status });
    if (q.salesInvoiceId) qb.andWhere('c.salesInvoiceId = :inv', { inv: q.salesInvoiceId });
    if (q.customerId) qb.andWhere('c.customerId = :cus', { cus: q.customerId });
    if (q.branchId) qb.andWhere('c.branchId = :br', { br: q.branchId });
    if (q.dateFrom) qb.andWhere('c.contractDate >= :df', { df: q.dateFrom.slice(0, 10) });
    if (q.dateTo) qb.andWhere('c.contractDate <= :dt', { dt: q.dateTo.slice(0, 10) });
    if (q.search?.trim()) {
      qb.andWhere('(c.contractNumber LIKE :s OR c.invoiceNumber LIKE :s OR c.customerName LIKE :s)', { s: `%${q.search.trim()}%` });
    }
    qb.orderBy('c.createdAt', 'DESC').skip(q.skip).take(q.perPage);
    const [rows, total] = await qb.getManyAndCount();

    const ids = rows.map((r) => r.id);
    const totals: { contractId: string; items: string; qty: string; net: string }[] = ids.length
      ? await this.dataSource
          .getRepository(SalesContractItem)
          .createQueryBuilder('ci')
          .select('ci.contractId', 'contractId')
          .addSelect('COUNT(*)', 'items')
          .addSelect('SUM(ci.quantity)', 'qty')
          .addSelect('SUM(ci.lineNet)', 'net')
          .where('ci.contractId IN (:...ids)', { ids })
          .andWhere('ci.deletedAt IS NULL')
          .groupBy('ci.contractId')
          .getRawMany()
      : [];
    const t = new Map(totals.map((r) => [r.contractId, r]));
    const branches = await this.names('branches', rows.map((r) => r.branchId));
    return paginate(
      rows.map((r) => ({
        ...r,
        branchName: r.branchId ? branches.get(r.branchId) ?? null : null,
        itemsCount: Number(t.get(r.id)?.items ?? 0),
        totalQuantity: Number(t.get(r.id)?.qty ?? 0),
        totalNet: round2(Number(t.get(r.id)?.net ?? 0)),
      })),
      total,
      q.page,
      q.perPage,
    );
  }

  private async findEntity(id: string, scope: BranchScope, manager: EntityManager = this.dataSource.manager): Promise<SalesContract> {
    const c = await manager.getRepository(SalesContract).findOne({ where: { id } });
    if (!c || !isWithinBranchScope(c.branchId, scope)) throw new NotFoundException('لم يتم العثور على العقد');
    return c;
  }

  /** Full contract: items with their current specification, invoice-side status, linked orders, warnings, history. */
  async findOne(id: string, scope: BranchScope) {
    const manager = this.dataSource.manager;
    const contract = await this.findEntity(id, scope);
    const items = await manager.getRepository(SalesContractItem).find({ where: { contractId: id }, order: { lineNumber: 'ASC' } });
    const versionIds = items.flatMap((i) => [i.currentVersionId, i.approvedVersionId]).filter((v): v is string => !!v);
    const versions = versionIds.length ? await manager.getRepository(SalesContractItemVersion).find({ where: { id: In(versionIds) } }) : [];
    const vById = new Map(versions.map((v) => [v.id, v]));

    const invoice = await manager.getRepository(SalesInvoice).findOne({ where: { id: contract.salesInvoiceId }, withDeleted: true });
    const lineIds = [...new Set(items.map((i) => i.salesInvoiceItemId))];
    const invoiceLines = lineIds.length ? await manager.getRepository(SalesInvoiceItem).find({ where: { id: In(lineIds) }, withDeleted: true }) : [];
    const lineById = new Map(invoiceLines.map((l) => [l.id, l]));
    const [returned, contractedAll, orders] = await Promise.all([
      this.returnedByLine(lineIds, manager),
      this.contractedByLine(lineIds, manager),
      this.ordersByLine(lineIds, manager),
    ]);

    const warnings: string[] = [];
    const active = contract.status !== ContractStatus.CANCELLED;
    if (active && invoice && invoice.status !== SalesInvoiceStatus.POSTED) {
      warnings.push(invoice.status === SalesInvoiceStatus.REVERSED ? 'الفاتورة الأصلية تم عكسها — راجع هذا العقد أو ألغِه' : 'الفاتورة الأصلية لم تعد مُرحّلة');
    }

    const itemRows = items.map((i) => {
      const line = lineById.get(i.salesInvoiceItemId);
      const current = i.currentVersionId ? vById.get(i.currentVersionId) ?? null : null;
      const lineOrders = orders.get(i.salesInvoiceItemId) ?? [];
      const ret = round3(returned.get(i.salesInvoiceItemId) ?? 0);
      if (active && line && (contractedAll.get(i.salesInvoiceItemId) ?? 0) - (Number(line.quantity) - ret) > EPS) {
        warnings.push(`«${i.productName ?? ''}»: تم إرجاع ${ret} من الفاتورة بعد التعاقد — الكمية المتعاقد عليها أكبر من الباقي في الفاتورة`);
      }
      if (active && contract.status !== ContractStatus.CONFIRMED) {
        for (const o of lineOrders.filter((x) => STARTED.includes(x.status))) {
          warnings.push(`«${i.productName ?? ''}»: أمر التصنيع ${o.orderNumber ?? ''} بدأ قبل تأكيد العقد — يُنفَّذ بمواصفات الفاتورة`);
        }
      }
      return {
        ...i,
        invoiceLine: line
          ? { quantity: Number(line.quantity), returnedQuantity: ret, deliveredQuantity: Number(line.deliveredQuantity) || 0, lineType: line.lineType }
          : null,
        spec: current
          ? {
              versionId: current.id,
              versionNo: current.versionNo,
              status: current.status,
              templateId: current.templateId,
              templateName: current.templateName,
              fields: current.fields,
              values: current.values,
              missingRequired: missingRequired(current.fields, current.values).map((f) => f.key),
            }
          : null,
        manufacturingOrders: lineOrders.map((o) => ({ id: o.id, orderNumber: o.orderNumber, status: o.status, quantity: Number(o.quantity) })),
      };
    });

    const events = await manager.getRepository(SalesContractEvent).find({ where: { contractId: id }, order: { createdAt: 'DESC' } });
    const users = await this.names('users', [...events.map((e) => e.userId), contract.createdBy, contract.cancelledBy]);
    const branches = await this.names('branches', [contract.branchId]);
    return {
      ...contract,
      branchName: contract.branchId ? branches.get(contract.branchId) ?? null : null,
      createdByName: contract.createdBy ? users.get(contract.createdBy) ?? null : null,
      cancelledByName: contract.cancelledBy ? users.get(contract.cancelledBy) ?? null : null,
      invoice: invoice ? { id: invoice.id, invoiceNumber: invoice.invoiceNumber, invoiceDate: invoice.invoiceDate, status: invoice.status, totalAmount: Number(invoice.totalAmount) } : null,
      editable: EDITABLE_STATUSES.includes(contract.status),
      items: itemRows,
      totals: {
        quantity: round3(itemRows.reduce((s, i) => s + Number(i.quantity), 0)),
        net: round2(itemRows.reduce((s, i) => s + Number(i.lineNet), 0)),
      },
      warnings,
      events: events.map((e) => ({ ...e, userName: e.userId ? users.get(e.userId) ?? null : null })),
    };
  }

  // ─────────────────────────────── edit ───────────────────────────────

  private assertEditable(c: SalesContract): void {
    if (!EDITABLE_STATUSES.includes(c.status)) throw new BadRequestException('لا يمكن تعديل العقد في حالته الحالية');
  }

  async update(id: string, dto: UpdateContractDto, actorId: string | undefined, scope: BranchScope) {
    await this.dataSource.transaction(async (manager) => {
      const c = await manager.getRepository(SalesContract).findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
      if (!c || !isWithinBranchScope(c.branchId, scope)) throw new NotFoundException('لم يتم العثور على العقد');
      this.assertEditable(c);
      const patch: Partial<SalesContract> = { updatedBy: actorId ?? null };
      if (dto.expectedDeliveryDate !== undefined) patch.expectedDeliveryDate = dto.expectedDeliveryDate ? dto.expectedDeliveryDate.slice(0, 10) : null;
      if (dto.notes !== undefined) patch.notes = dto.notes?.trim() || null;
      if (dto.internalNotes !== undefined) patch.internalNotes = dto.internalNotes?.trim() || null;
      await manager.update(SalesContract, id, patch);
      await this.event(manager, id, ContractEventAction.UPDATED, actorId);
    });
    return this.findOne(id, scope);
  }

  async saveSpec(id: string, itemId: string, dto: SaveSpecDto, actorId: string | undefined, scope: BranchScope) {
    await this.dataSource.transaction(async (manager) => {
      const c = await manager.getRepository(SalesContract).findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
      if (!c || !isWithinBranchScope(c.branchId, scope)) throw new NotFoundException('لم يتم العثور على العقد');
      this.assertEditable(c);
      const item = await manager.getRepository(SalesContractItem).findOne({ where: { id: itemId, contractId: id } });
      if (!item) throw new NotFoundException('الصنف غير موجود في العقد');
      const vRepo = manager.getRepository(SalesContractItemVersion);
      let version = item.currentVersionId ? await vRepo.findOne({ where: { id: item.currentVersionId } }) : null;
      if (!version || version.status !== SpecVersionStatus.DRAFT) throw new BadRequestException('مواصفات هذا الصنف معتمدة — التعديل يتم بطلب تعديل');

      if (dto.templateId !== undefined && (dto.templateId ?? null) !== version.templateId) {
        const template = dto.templateId ? await this.template(dto.templateId, manager) : null;
        version.templateId = template?.id ?? null;
        version.templateName = template?.nameAr ?? null;
        version.fields = template ? this.snapshot(template) : [];
        item.templateId = version.templateId;
      }
      version.values = cleanSpecValues(version.fields, dto.values);
      version.updatedBy = actorId ?? null;
      version = await vRepo.save(version);
      if (dto.description !== undefined) item.description = dto.description?.trim() || item.productName;
      await manager.save(item);
      await manager.update(SalesContract, id, { updatedBy: actorId ?? null });
      await this.event(manager, id, ContractEventAction.SPEC_SAVED, actorId, { note: item.productName });
    });
    return this.findOne(id, scope);
  }

  async cancel(id: string, dto: CancelContractDto, actorId: string | undefined, scope: BranchScope) {
    await this.dataSource.transaction(async (manager) => {
      const c = await manager.getRepository(SalesContract).findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
      if (!c || !isWithinBranchScope(c.branchId, scope)) throw new NotFoundException('لم يتم العثور على العقد');
      if (c.status === ContractStatus.CANCELLED) throw new BadRequestException('العقد ملغى بالفعل');
      if (c.status === ContractStatus.CONFIRMED) throw new BadRequestException('العقد المؤكَّد يُلغى بطلب إلغاء');
      const reason = dto.reason?.trim();
      if (!reason) throw new BadRequestException('سبب الإلغاء مطلوب');
      await manager.update(SalesContract, id, {
        status: ContractStatus.CANCELLED,
        cancelledAt: new Date(),
        cancelledBy: actorId ?? null,
        cancelReason: reason,
        updatedBy: actorId ?? null,
      });
      await this.event(manager, id, ContractEventAction.CANCELLED, actorId, { fromStatus: c.status, toStatus: ContractStatus.CANCELLED, note: reason });
    });
    return this.findOne(id, scope);
  }

  // ─────────────────────────────── helpers ───────────────────────────────

  private async event(
    manager: EntityManager,
    contractId: string,
    action: ContractEventAction,
    userId: string | undefined,
    extra: { fromStatus?: string | null; toStatus?: string | null; note?: string | null } = {},
  ): Promise<void> {
    await manager.getRepository(SalesContractEvent).save(
      manager.getRepository(SalesContractEvent).create({
        contractId,
        action,
        fromStatus: extra.fromStatus ?? null,
        toStatus: extra.toStatus ?? null,
        note: extra.note ?? null,
        userId: userId ?? null,
      }),
    );
  }

  private async names(kind: 'users' | 'branches', ids: (string | null | undefined)[]): Promise<Map<string, string>> {
    const unique = [...new Set(ids.filter((v): v is string => !!v))];
    if (!unique.length) return new Map();
    if (kind === 'users') {
      const rows = await this.dataSource.getRepository(User).find({ where: { id: In(unique) }, withDeleted: true });
      return new Map(rows.map((u) => [u.id, u.fullName]));
    }
    const rows: { id: string; name: string }[] = await this.dataSource.query(`SELECT id, name FROM branches WHERE id IN (${unique.map(() => '?').join(',')})`, unique);
    return new Map(rows.map((b) => [b.id, b.name]));
  }
}
