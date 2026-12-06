import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { promises as fs } from 'fs';
import { join, resolve, sep } from 'path';
import { randomUUID } from 'crypto';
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
import { ProductImage } from '../product/entities/product-image.entity';
import { ProductCategory } from '../product-category/entities/product-category.entity';
import { Customer } from '../customer/entities/customer.entity';
import { FiscalYear } from '../fiscal-year/entities/fiscal-year.entity';
import { User } from '../user/entities/user.entity';
import { SalesContract } from './entities/sales-contract.entity';
import { ContractProductImage, SalesContractItem } from './entities/sales-contract-item.entity';
import { SalesContractSketch } from './entities/sales-contract-sketch.entity';
import { SalesContractItemVersion } from './entities/sales-contract-item-version.entity';
import { SalesContractEvent } from './entities/sales-contract-event.entity';
import { SpecTemplate } from './entities/spec-template.entity';
import {
  CancelContractDto,
  ReopenContractDto,
  ContractQueryDto,
  CreateContractDto,
  SaveDesignDto,
  SaveSketchDto,
  SaveSpecDto,
  UpdateContractDto,
} from './dto/sales-contract.dto';
import { ContractDesignMode, ContractEventAction, ContractStatus, EDITABLE_STATUSES, SpecVersionStatus } from './sales-contract.enum';
import { SpecFieldDef, cleanSpecValues, missingRequired, prefillFromInvoiceLine } from './spec-values.util';

const round2 = (v: number) => Math.round(v * 100) / 100;
const round3 = (v: number) => Math.round(v * 1000) / 1000;
const EPS = 1e-6;
const STARTED = [ManufacturingOrderStatus.IN_PROGRESS, ManufacturingOrderStatus.PRODUCED, ManufacturingOrderStatus.DONE];

/** PRIVATE storage for sketch previews — not under the public /uploads static folder. */
export const CONTRACT_STORAGE_ROOT = join(process.cwd(), 'storage', 'contracts');
export const MAX_SKETCH_BYTES = 8 * 1024 * 1024;
const PUBLIC_UPLOADS = resolve(process.cwd(), 'uploads');

export interface UploadedSketchFile {
  mimetype: string;
  size: number;
  buffer: Buffer;
}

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
  lineType: string;
  images: ContractProductImage[];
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
    // Every product on the invoice except services (stock and made-to-order lines).
    const lines = invoice.items.filter((i) => i.lineType !== SalesLineType.SERVICE);
    const ids = lines.map((l) => l.id);
    const productIds = [...new Set(lines.map((l) => l.productId))];
    const [returned, contracted, orders, templates, images] = await Promise.all([
      this.returnedByLine(ids, manager),
      this.contractedByLine(ids, manager),
      this.ordersByLine(ids, manager),
      this.defaultTemplates(productIds, manager),
      this.productImages(productIds, manager),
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
        lineType: l.lineType ?? SalesLineType.STOCK,
        images: images.get(l.productId) ?? [],
        dimensions: l.dimensions,
        color: l.color,
        material: l.material,
        specifications: l.specifications,
        defaultTemplateId: templates.get(l.productId) ?? null,
        manufacturingOrders: (orders.get(l.id) ?? []).map((o) => ({ id: o.id, orderNumber: o.orderNumber, status: o.status })),
      };
    });
  }

  /** Product images per product: primary first, then display order. */
  private async productImages(productIds: string[], manager: EntityManager): Promise<Map<string, ContractProductImage[]>> {
    const out = new Map<string, ContractProductImage[]>();
    if (!productIds.length) return out;
    const rows = await manager.getRepository(ProductImage).find({
      where: { productId: In(productIds) },
      order: { isPrimary: 'DESC', displayOrder: 'ASC', createdAt: 'ASC' },
    });
    for (const r of rows) {
      out.set(r.productId, [...(out.get(r.productId) ?? []), { id: r.id, url: r.url, originalName: r.originalName, isPrimary: r.isPrimary }]);
    }
    return out;
  }

  /** The invoice's active (non-cancelled) contract, if any — one contract covers the whole invoice. */
  private async activeContractOf(invoiceId: string, manager: EntityManager): Promise<SalesContract | null> {
    return manager.getRepository(SalesContract).findOne({ where: { salesInvoiceId: invoiceId, status: Not(ContractStatus.CANCELLED) } });
  }

  /** What the creation wizard needs: the invoice header + its made-to-order lines and their remaining quantities. */
  async contractable(invoiceId: string, scope: BranchScope) {
    const manager = this.dataSource.manager;
    const invoice = await this.loadInvoice(invoiceId, scope, manager);
    const customer = await manager.getRepository(Customer).findOne({ where: { id: invoice.customerId }, withDeleted: true });
    const lines = await this.contractableLinesOf(invoice, manager);
    const existing = await this.activeContractOf(invoice.id, manager);
    let blockedReason: string | null = null;
    if (invoice.status !== SalesInvoiceStatus.POSTED) blockedReason = 'العقد يُنشأ من فاتورة مُرحّلة فقط';
    else if (existing) blockedReason = `للفاتورة عقد قائم بالفعل (${existing.contractNumber}) — ألغِه أولاً لإنشاء عقد جديد`;
    else if (!lines.length) blockedReason = 'لا توجد في الفاتورة منتجات (غير الخدمات)';
    else if (!lines.some((l) => l.remainingQuantity > EPS)) blockedReason = 'كل كميات منتجات هذه الفاتورة مُرتجعة';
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
      existingContractId: existing?.id ?? null,
    };
  }

  // ─────────────────────────────── create ───────────────────────────────

  async create(dto: CreateContractDto, actorId: string | undefined, scope: BranchScope): Promise<SalesContract> {
    const id = await this.dataSource.transaction(async (manager) => {
      // Serialise contract creation per invoice (two users contracting the same
      // line at once). Only a row lock — the invoice itself is not modified.
      const invoice = await this.loadInvoice(dto.salesInvoiceId, scope, manager, true);
      if (invoice.status !== SalesInvoiceStatus.POSTED) throw new BadRequestException('العقد يُنشأ من فاتورة مُرحّلة فقط');

      const existing = await this.activeContractOf(invoice.id, manager);
      if (existing) throw new BadRequestException(`للفاتورة عقد قائم بالفعل (${existing.contractNumber}) — ألغِه أولاً لإنشاء عقد جديد`);

      // The contract covers EVERY product line (not services) at its full remaining quantity.
      const lines = (await this.contractableLinesOf(invoice, manager)).filter((l) => l.remainingQuantity > EPS);
      if (!lines.length) throw new BadRequestException('لا توجد في الفاتورة منتجات (غير الخدمات)');
      const byId = new Map(lines.map((l) => [l.salesInvoiceItemId, l]));
      const settings = new Map<string, NonNullable<CreateContractDto['items']>[number]>();
      for (const it of dto.items ?? []) {
        if (!byId.has(it.salesInvoiceItemId)) throw new BadRequestException('أحد الأصناف ليس من منتجات هذه الفاتورة');
        settings.set(it.salesInvoiceItemId, it);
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
      for (const line of lines) {
        const it = settings.get(line.salesInvoiceItemId) ?? { salesInvoiceItemId: line.salesInvoiceItemId };
        const src = invoiceLines.get(line.salesInvoiceItemId)!;
        const qty = line.remainingQuantity;
        const templateId = it.templateId === undefined ? line.defaultTemplateId : it.templateId;
        const template = templateId ? await this.template(templateId, manager) : null;
        const fields = template ? this.snapshot(template) : [];
        const values = { ...prefillFromInvoiceLine(fields, src), ...cleanSpecValues(fields, it.values) };
        const item = await manager.getRepository(SalesContractItem).save(
          manager.getRepository(SalesContractItem).create({
            contractId: contract.id,
            lineNumber: ++lineNumber,
            salesInvoiceItemId: src.id,
            productId: src.productId,
            lineType: line.lineType,
            designMode: it.designMode ?? ContractDesignMode.STANDARD,
            productImages: line.images,
            selectedImageIds: this.pickImages(line.images, it.selectedImageIds),
            productCode: src.productCode,
            productName: src.productName,
            unitName: src.unitName,
            description: it.description?.trim() || src.productName,
            quantity: qty,
            unitPrice: Number(src.unitPrice),
            lineNet: Number(src.quantity) ? round2((Number(src.netBeforeTax) * qty) / Number(src.quantity)) : 0,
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
    const sketches = items.length
      ? await manager.getRepository(SalesContractSketch).find({
          where: { contractItemId: In(items.map((i) => i.id)) },
          select: { id: true, contractItemId: true, revision: true, width: true, height: true, previewFile: true, updatedAt: true },
        })
      : [];
    const sketchByItem = new Map(sketches.map((k) => [k.contractItemId, k]));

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
        productImages: i.productImages ?? [],
        selectedImageIds: i.selectedImageIds ?? [],
        sketch: (() => {
          const k = sketchByItem.get(i.id);
          return k ? { revision: k.revision, width: k.width, height: k.height, hasPreview: !!k.previewFile, updatedAt: k.updatedAt } : null;
        })(),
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
      /** What still blocks «اعتماد العقد» (shown before the user tries). */
      confirmBlockers: EDITABLE_STATUSES.includes(contract.status) ? await this.confirmBlockers(contract, manager) : [],
      confirmedByName: contract.confirmedBy ? (await this.names('users', [contract.confirmedBy])).get(contract.confirmedBy) ?? null : null,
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

  // ─────────────────────────────── design & sketch ───────────────────────────────

  /** Keep only ids of the item's own images; none given → all of them. */
  private pickImages(images: ContractProductImage[], ids: string[] | null | undefined): string[] {
    if (ids === undefined || ids === null) return images.map((i) => i.id);
    const own = new Set(images.map((i) => i.id));
    return [...new Set(ids)].filter((x) => own.has(x));
  }

  private async lockedItem(id: string, itemId: string, scope: BranchScope, manager: EntityManager) {
    const c = await manager.getRepository(SalesContract).findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
    if (!c || !isWithinBranchScope(c.branchId, scope)) throw new NotFoundException('لم يتم العثور على العقد');
    this.assertEditable(c);
    const item = await manager.getRepository(SalesContractItem).findOne({ where: { id: itemId, contractId: id } });
    if (!item) throw new NotFoundException('الصنف غير موجود في العقد');
    return { c, item };
  }

  private async readItem(id: string, itemId: string, scope: BranchScope) {
    await this.findEntity(id, scope);
    const item = await this.dataSource.getRepository(SalesContractItem).findOne({ where: { id: itemId, contractId: id } });
    if (!item) throw new NotFoundException('الصنف غير موجود في العقد');
    return item;
  }

  /** «نفس صور المنتج» (which images) or «تصميم مخصص» (opens the sketch editor). */
  async saveDesign(id: string, itemId: string, dto: SaveDesignDto, actorId: string | undefined, scope: BranchScope) {
    await this.dataSource.transaction(async (manager) => {
      const { item } = await this.lockedItem(id, itemId, scope, manager);
      item.designMode = dto.designMode;
      if (dto.selectedImageIds !== undefined) item.selectedImageIds = this.pickImages(item.productImages ?? [], dto.selectedImageIds);
      await manager.save(item);
      await manager.update(SalesContract, id, { updatedBy: actorId ?? null });
      const label = dto.designMode === ContractDesignMode.CUSTOM ? 'تصميم مخصص' : 'نفس صور المنتج';
      await this.event(manager, id, ContractEventAction.DESIGN_SAVED, actorId, { note: `${item.productName ?? ''}: ${label}` });
    });
    return this.findOne(id, scope);
  }

  async getSketch(id: string, itemId: string, scope: BranchScope) {
    const item = await this.readItem(id, itemId, scope);
    const k = await this.dataSource.getRepository(SalesContractSketch).findOne({ where: { contractItemId: item.id } });
    return k ? { revision: k.revision, width: k.width, height: k.height, canvasJson: k.canvasJson, updatedAt: k.updatedAt } : null;
  }

  /** Save the canvas (JSON, re-editable) + its PNG preview. Only for a custom-design item of a draft contract. */
  async saveSketch(
    id: string,
    itemId: string,
    files: { canvas?: UploadedSketchFile; preview?: UploadedSketchFile },
    dto: SaveSketchDto,
    actorId: string | undefined,
    scope: BranchScope,
  ) {
    const canvas = files.canvas;
    const preview = files.preview;
    if (!canvas?.buffer?.length) throw new BadRequestException('الرسم فارغ');
    if (!preview?.buffer?.length || preview.mimetype !== 'image/png') throw new BadRequestException('معاينة الرسم يجب أن تكون صورة PNG');
    // PNG signature — never trust the declared mime type alone.
    if (!preview.buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
      throw new BadRequestException('معاينة الرسم يجب أن تكون صورة PNG');
    }
    const json = canvas.buffer.toString('utf8');
    try {
      const parsed = JSON.parse(json) as unknown;
      if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { objects?: unknown }).objects)) throw new Error('shape');
    } catch {
      throw new BadRequestException('بيانات الرسم غير صحيحة');
    }

    let oldFile: string | null = null;
    let newFile = '';
    await this.dataSource.transaction(async (manager) => {
      const { item } = await this.lockedItem(id, itemId, scope, manager);
      if (item.designMode !== ContractDesignMode.CUSTOM) throw new BadRequestException('الرسم متاح للأصناف ذات التصميم المخصص فقط');
      const repo = manager.getRepository(SalesContractSketch);
      let k = await repo.findOne({ where: { contractItemId: item.id }, lock: { mode: 'pessimistic_write' } });
      newFile = `sketch-${item.id}-${randomUUID()}.png`;
      await this.writePrivate(id, newFile, preview.buffer);
      if (k) {
        oldFile = k.previewFile;
        k.revision += 1;
        k.canvasJson = json;
        k.width = Math.round(dto.width);
        k.height = Math.round(dto.height);
        k.previewFile = newFile;
        k.updatedBy = actorId ?? null;
      } else {
        k = repo.create({
          contractItemId: item.id,
          contractId: id,
          revision: 1,
          canvasJson: json,
          width: Math.round(dto.width),
          height: Math.round(dto.height),
          previewFile: newFile,
          createdBy: actorId ?? null,
          updatedBy: actorId ?? null,
        });
      }
      await repo.save(k);
      await manager.update(SalesContract, id, { updatedBy: actorId ?? null });
      await this.event(manager, id, ContractEventAction.SKETCH_SAVED, actorId, { note: `${item.productName ?? ''} (${k.revision})` });
    }).catch(async (e) => {
      if (newFile) await fs.unlink(join(CONTRACT_STORAGE_ROOT, id, newFile)).catch(() => undefined);
      throw e;
    });
    if (oldFile) await fs.unlink(join(CONTRACT_STORAGE_ROOT, id, oldFile)).catch(() => undefined);
    return this.getSketch(id, itemId, scope);
  }

  /** The sketch PNG preview (private file). */
  async sketchPreview(id: string, itemId: string, scope: BranchScope) {
    const item = await this.readItem(id, itemId, scope);
    const k = await this.dataSource.getRepository(SalesContractSketch).findOne({ where: { contractItemId: item.id } });
    if (!k?.previewFile) throw new NotFoundException('لا يوجد رسم لهذا الصنف');
    const path = join(CONTRACT_STORAGE_ROOT, id, k.previewFile);
    await fs.access(path).catch(() => {
      throw new NotFoundException('ملف الرسم غير موجود');
    });
    return { path, mimeType: 'image/png', fileName: `${item.productName ?? 'sketch'}.png` };
  }

  /**
   * One of the item's product images, streamed through the API (with CORS) so
   * the sketch editor can draw on it and still export the canvas.
   */
  async itemImage(id: string, itemId: string, imageId: string, scope: BranchScope) {
    const item = await this.readItem(id, itemId, scope);
    const img = (item.productImages ?? []).find((i) => i.id === imageId);
    if (!img) throw new NotFoundException('الصورة غير موجودة');
    const path = resolve(process.cwd(), img.url.replace(/^\/+/, ''));
    if (!path.startsWith(PUBLIC_UPLOADS + sep)) throw new NotFoundException('الصورة غير موجودة');
    await fs.access(path).catch(() => {
      throw new NotFoundException('ملف الصورة غير موجود');
    });
    const row = await this.dataSource.getRepository(ProductImage).findOne({ where: { id: imageId }, withDeleted: true });
    return { path, mimeType: row?.mimeType ?? 'image/jpeg', fileName: img.originalName ?? 'image' };
  }

  private async writePrivate(contractId: string, name: string, buffer: Buffer): Promise<void> {
    const dir = join(CONTRACT_STORAGE_ROOT, contractId);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(join(dir, name), buffer);
  }

  // ─────────────────────────────── workflow ───────────────────────────────

  /** What still blocks confirming the contract (empty → it can be confirmed). */
  private async confirmBlockers(c: SalesContract, manager: EntityManager): Promise<string[]> {
    const out: string[] = [];
    const invoice = await manager.getRepository(SalesInvoice).findOne({ where: { id: c.salesInvoiceId }, withDeleted: true });
    if (!invoice || invoice.status !== SalesInvoiceStatus.POSTED) out.push('الفاتورة الأصلية غير مُرحّلة — لا يمكن اعتماد العقد');
    const items = await manager.getRepository(SalesContractItem).find({ where: { contractId: c.id }, order: { lineNumber: 'ASC' } });
    if (!items.length) out.push('العقد لا يحتوي على أصناف');
    const vIds = items.map((i) => i.currentVersionId).filter((v): v is string => !!v);
    const versions = vIds.length ? await manager.getRepository(SalesContractItemVersion).find({ where: { id: In(vIds) } }) : [];
    const vById = new Map(versions.map((v) => [v.id, v]));
    const sketches = items.length
      ? await manager.getRepository(SalesContractSketch).find({ where: { contractItemId: In(items.map((i) => i.id)) }, select: { id: true, contractItemId: true } })
      : [];
    const sketched = new Set(sketches.map((k) => k.contractItemId));
    for (const i of items) {
      const v = i.currentVersionId ? vById.get(i.currentVersionId) : null;
      const missing = v ? missingRequired(v.fields, v.values) : [];
      if (missing.length) out.push(`«${i.productName ?? ''}»: أكمل المواصفات المطلوبة (${missing.map((f) => f.labelAr).join('، ')})`);
      if (i.designMode === ContractDesignMode.CUSTOM && !sketched.has(i.id)) out.push(`«${i.productName ?? ''}»: التصميم مخصص ولم يُرسم بعد — افتح محرر الرسم واحفظ التصميم`);
    }
    return out;
  }

  /** Draft → confirmed: the specification of every item is approved (frozen) and the contract is final. */
  async confirm(id: string, actorId: string | undefined, scope: BranchScope) {
    await this.dataSource.transaction(async (manager) => {
      const c = await manager.getRepository(SalesContract).findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
      if (!c || !isWithinBranchScope(c.branchId, scope)) throw new NotFoundException('لم يتم العثور على العقد');
      if (c.status === ContractStatus.CONFIRMED) throw new BadRequestException('العقد معتمد بالفعل');
      if (!EDITABLE_STATUSES.includes(c.status)) throw new BadRequestException('لا يمكن اعتماد العقد في حالته الحالية');
      const blockers = await this.confirmBlockers(c, manager);
      if (blockers.length) throw new BadRequestException(blockers[0]);

      const now = new Date();
      const items = await manager.getRepository(SalesContractItem).find({ where: { contractId: id } });
      for (const i of items) {
        if (!i.currentVersionId) continue;
        await manager.update(
          SalesContractItemVersion,
          { id: i.currentVersionId, status: SpecVersionStatus.DRAFT },
          { status: SpecVersionStatus.APPROVED, approvedAt: now, approvedBy: actorId ?? null },
        );
        if (i.approvedVersionId && i.approvedVersionId !== i.currentVersionId) {
          await manager.update(SalesContractItemVersion, { id: i.approvedVersionId }, { status: SpecVersionStatus.SUPERSEDED });
        }
        await manager.update(SalesContractItem, i.id, { approvedVersionId: i.currentVersionId });
      }
      await manager.update(SalesContract, id, { status: ContractStatus.CONFIRMED, confirmedAt: now, confirmedBy: actorId ?? null, updatedBy: actorId ?? null });
      await this.event(manager, id, ContractEventAction.CONFIRMED, actorId, { fromStatus: c.status, toStatus: ContractStatus.CONFIRMED });
    });
    return this.findOne(id, scope);
  }

  /** Confirmed → draft for a change: each item gets a new draft spec version (the approved one is kept for history). */
  async reopen(id: string, dto: ReopenContractDto, actorId: string | undefined, scope: BranchScope) {
    await this.dataSource.transaction(async (manager) => {
      const c = await manager.getRepository(SalesContract).findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
      if (!c || !isWithinBranchScope(c.branchId, scope)) throw new NotFoundException('لم يتم العثور على العقد');
      if (c.status !== ContractStatus.CONFIRMED) throw new BadRequestException('يمكن إعادة فتح العقود المعتمدة فقط');
      const reason = dto.reason?.trim();
      if (!reason) throw new BadRequestException('سبب إعادة الفتح مطلوب');
      const vRepo = manager.getRepository(SalesContractItemVersion);
      const items = await manager.getRepository(SalesContractItem).find({ where: { contractId: id } });
      for (const i of items) {
        const cur = i.currentVersionId ? await vRepo.findOne({ where: { id: i.currentVersionId } }) : null;
        if (!cur || cur.status === SpecVersionStatus.DRAFT) continue;
        const next = await vRepo.save(
          vRepo.create({
            contractItemId: i.id,
            versionNo: cur.versionNo + 1,
            status: SpecVersionStatus.DRAFT,
            templateId: cur.templateId,
            templateName: cur.templateName,
            fields: cur.fields,
            values: cur.values,
            createdBy: actorId ?? null,
          }),
        );
        await manager.update(SalesContractItem, i.id, { currentVersionId: next.id });
      }
      await manager.update(SalesContract, id, {
        status: ContractStatus.DRAFT,
        revision: (c.revision || 1) + 1,
        confirmedAt: null,
        confirmedBy: null,
        updatedBy: actorId ?? null,
      });
      await this.event(manager, id, ContractEventAction.REOPENED, actorId, { fromStatus: c.status, toStatus: ContractStatus.DRAFT, note: reason });
    });
    return this.findOne(id, scope);
  }

  /** Log a print / PDF (no file is stored — the browser renders it). */
  async printed(id: string, actorId: string | undefined, scope: BranchScope) {
    const c = await this.findEntity(id, scope);
    await this.event(this.dataSource.manager, c.id, ContractEventAction.PRINTED, actorId, { note: `rev ${c.revision}` });
    return { ok: true };
  }

  async cancel(id: string, dto: CancelContractDto, actorId: string | undefined, scope: BranchScope) {
    await this.dataSource.transaction(async (manager) => {
      const c = await manager.getRepository(SalesContract).findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
      if (!c || !isWithinBranchScope(c.branchId, scope)) throw new NotFoundException('لم يتم العثور على العقد');
      if (c.status === ContractStatus.CANCELLED) throw new BadRequestException('العقد ملغى بالفعل');
      if (c.status === ContractStatus.CONFIRMED) throw new BadRequestException('العقد معتمد — أعد فتحه للتعديل أولاً ثم ألغِه');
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
