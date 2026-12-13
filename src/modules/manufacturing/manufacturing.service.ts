import { assertWholeQuantities } from '../unit/unit-quantity.check';
import { ManufacturingStageService } from './manufacturing-stage.service';
import { ManufacturingProductionService } from './manufacturing-production.service';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { BranchScope, applyBranchScope, isWithinBranchScope, resolveWriteBranch } from "../../common/utils/branch-scope.util";
import { Brackets, DataSource, EntityManager, In, Repository } from 'typeorm';
import { ManufacturingOrder } from './entities/manufacturing-order.entity';
import { ManufacturingOrderComponent } from './entities/manufacturing-order-component.entity';
import { ManufacturingOrderStatus } from './enums/manufacturing.enum';
import { CreateManufacturingOrderDto } from './dto/create-manufacturing-order.dto';
import { UpdateManufacturingOrderDto } from './dto/update-manufacturing-order.dto';
import { ManufacturingComponentDto } from './dto/manufacturing-component.dto';
import { ManufacturingOrderQueryDto } from './dto/manufacturing-order-query.dto';
import { Product } from '../product/entities/product.entity';
import { Supplier } from '../supplier/entities/supplier.entity';
import { ProductComponent } from '../product/entities/product-component.entity';
import { SalesInvoiceItem } from '../sales-invoice/entities/sales-invoice-item.entity';
import { SalesDeliveryItem } from '../sales-delivery/entities/sales-delivery-item.entity';
import { Customer } from '../customer/entities/customer.entity';
import { Branch } from '../branch/entities/branch.entity';
import { FiscalYear } from '../fiscal-year/entities/fiscal-year.entity';
import { User } from '../user/entities/user.entity';
import { SequenceService } from '../sequence/sequence.service';
import { paginate } from '../../common/utils/pagination.util';
import { PaginatedResult } from '../../common/interfaces/api-response.interface';
import { businessToday } from '../../common/utils/business-date.util';
import { directMaterialLinesOf } from './direct-material.util';

export interface ManufacturingOrderListItem {
  id: string;
  orderNumber: string | null;
  orderDate: string;
  productId: string;
  productName: string | null;
  customerName: string | null;
  quantity: number;
  deliveryDate: string | null;
  status: ManufacturingOrderStatus;
  sourceNumber: string | null;
  factorySupplierId: string | null;
  factorySupplierName: string | null;
  manufacturingFee: number;
  /** Fee already booked to the supplier (at start of execution). */
  feeBookedAt: Date | null;
  startedAt: Date | null;
  producedAt: Date | null;
  /** Past the promised delivery date and still not produced/done. */
  isLate: boolean;
  /** Quantity delivered to the customer so far (from the linked delivery lines). */
  deliveredQuantity: number;
  /** Internal production stage the PRODUCT is at (not the order status). */
  currentStageId: string | null;
  currentStageName: string | null;
  currentStageStatus: string | null;
  stagesDone: number;
  stagesTotal: number;
}

/** Per-supplier manufacturing statement: what is with the factory, what's late, fees. */
export interface SupplierManufacturingStatement {
  summary: {
    ordersCount: number;
    openCount: number;
    lateCount: number;
    producedCount: number;
    doneCount: number;
    totalFees: number;
    bookedFees: number;
  };
  orders: ManufacturingOrderListItem[];
}

const OPEN_STATUSES = [ManufacturingOrderStatus.NEW, ManufacturingOrderStatus.IN_PROGRESS];

/** «Today» in Egypt (the server may run on UTC). */
function todayIso(): string {
  return businessToday();
}

/** One manufacturing line to spawn an order from (from a sales invoice). */
export interface ManufacturingFromInvoiceInput {
  productId: string;
  productName: string | null;
  quantity: number;
  customerId: string | null;
  customerName: string | null;
  branchId: string | null;
  fiscalYearId: string | null;
  orderDate: string;
  deliveryDate: string | null;
  dimensions: string | null;
  color: string | null;
  material: string | null;
  specifications: string | null;
  /** External factory chosen on the invoice line (null = in-house). Only stored on
   *  the order here; the fee is posted to the supplier when the order is STARTED. */
  factorySupplierId?: string | null;
  /** Manufacturing fee for the whole order (already per-unit × quantity). */
  manufacturingFee?: number;
  sourceType: string;
  sourceId: string;
  sourceNumber: string | null;
  /** The exact invoice line this order fulfils (for the delivery back-link). */
  salesInvoiceItemId?: string | null;
  accountingPeriodId?: string | null;
  /** Per-order BOM from the invoice line, quantities PER UNIT (scaled by
   *  `quantity` here). When empty the product's default BOM is copied instead. */
  components?: { componentProductId: string; quantity: number; warehouseId?: string | null }[];
  actorId?: string | null;
}

@Injectable()
export class ManufacturingService {
  constructor(
    private readonly production: ManufacturingProductionService,
    private readonly stages: ManufacturingStageService,
    @InjectRepository(ManufacturingOrder)
    private readonly orderRepository: Repository<ManufacturingOrder>,
    @InjectRepository(Product)
    private readonly productRepository: Repository<Product>,
    @InjectRepository(ProductComponent)
    private readonly productComponentRepository: Repository<ProductComponent>,
    @InjectRepository(Customer)
    private readonly customerRepository: Repository<Customer>,
    @InjectRepository(Branch)
    private readonly branchRepository: Repository<Branch>,
    @InjectRepository(FiscalYear)
    private readonly fiscalYearRepository: Repository<FiscalYear>,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    private readonly sequenceService: SequenceService,
    private readonly dataSource: DataSource,
  ) {}

  // =========================================================
  // CREATE / UPDATE / DELETE
  // =========================================================
  async create(
    dto: CreateManufacturingOrderDto,
    actorId?: string,
    branchScope: BranchScope = null,
  ): Promise<ManufacturingOrder> {
    const product = await this.productRepository.findOne({ where: { id: dto.productId } });
    if (!product) throw new NotFoundException('المنتج غير موجود');
    await assertWholeQuantities(this.dataSource.manager, [{ productId: product.id, quantity: dto.quantity, productName: product.name }]);
    const customer = dto.customerId
      ? await this.customerRepository.findOne({ where: { id: dto.customerId } })
      : null;
    const fiscalYear = await this.resolveFiscalYear(dto.fiscalYearId ?? null);

    return this.dataSource.transaction(async (manager) => {
      const orderNumber = await this.sequenceService.nextDocumentNumber('MO', fiscalYear, manager);
      const repo = manager.getRepository(ManufacturingOrder);
      // Components: explicit lines if given, otherwise the product's default BOM.
      const components = await this.buildOrderComponents(dto.productId, dto.quantity, dto.components, manager);
      const saved = await repo.save(
        repo.create({
          orderNumber,
          orderDate: dto.orderDate,
          productId: dto.productId,
          productName: product.name,
          customerId: dto.customerId ?? null,
          customerName: customer?.name ?? null,
          quantity: dto.quantity,
          deliveryDate: dto.deliveryDate ?? null,
          dimensions: dto.dimensions ?? null,
          color: dto.color ?? null,
          material: dto.material ?? null,
          specifications: dto.specifications ?? null,
          status: ManufacturingOrderStatus.NEW,
          // A branch-restricted user's documents are forced onto their own branch.
          branchId: resolveWriteBranch(branchScope, dto.branchId),
          fiscalYearId: fiscalYear.id,
          // In-house orders carry no fee — their cost is components + workers' wages.
          manufacturingFee: dto.factorySupplierId ? dto.manufacturingFee ?? 0 : 0,
          factorySupplierId: dto.factorySupplierId ?? null,
          factorySupplierName: await this.supplierName(dto.factorySupplierId ?? null, manager),
          notes: dto.notes ?? null,
          components,
          createdBy: actorId ?? null,
        }),
      );
      // Internal production stages: the product's route, or the list sent by the editor.
      await this.stages.copyFromProduct(saved, manager);
      if (dto.stages && !saved.factorySupplierId) await this.stages.replaceOrderStages(saved, dto.stages, manager);
      if (dto.stagesStrictOrder !== undefined) await repo.update(saved.id, { stagesStrictOrder: dto.stagesStrictOrder });
      return saved;
    });
  }

  async update(
    id: string,
    dto: UpdateManufacturingOrderDto,
    actorId?: string,
    branchScope: BranchScope = null,
  ): Promise<ManufacturingOrder> {
    // In progress with the fee already posted: a changed fee posts an adjustment
    // for the difference first (product cost ↔ factory/internal fee account).
    const current = await this.getEditable(id, branchScope);
    if (
      current.feeJournalEntryId &&
      dto.manufacturingFee !== undefined &&
      Math.abs((dto.manufacturingFee ?? 0) - (current.manufacturingFee ?? 0)) >= 0.005
    ) {
      await this.production.adjustBookedFee(id, dto.manufacturingFee ?? 0, actorId, branchScope);
    }
    const order = await this.getEditable(id, branchScope);

    if (dto.productId && dto.productId !== order.productId) {
      // Material bought straight onto the order sits in THIS product's cost account.
      if ((await directMaterialLinesOf(this.dataSource.manager, order.id)).length) {
        throw new BadRequestException('تم شراء خامات مباشرة على هذا الأمر بتكلفة المنتج الحالي — لا يمكن تغيير المنتج');
      }
      const product = await this.productRepository.findOne({ where: { id: dto.productId } });
      if (!product) throw new NotFoundException('المنتج غير موجود');
      order.productId = dto.productId;
      order.productName = product.name;
    }
    if (dto.quantity !== undefined || dto.productId) {
      await assertWholeQuantities(this.dataSource.manager, [
        { productId: order.productId, quantity: dto.quantity ?? order.quantity, productName: order.productName },
      ]);
    }
    if (dto.customerId !== undefined) {
      order.customerId = dto.customerId ?? null;
      order.customerName = dto.customerId
        ? (await this.customerRepository.findOne({ where: { id: dto.customerId } }))?.name ?? null
        : null;
    }
    // Once the fee is booked to the supplier (at start) the FACTORY is locked;
    // the fee itself may change (adjusted above).
    if (order.feeJournalEntryId) {
      if (dto.factorySupplierId !== undefined && (dto.factorySupplierId ?? null) !== order.factorySupplierId) {
        throw new BadRequestException('المورّد مُرحّلة عليه الرسوم بالفعل ولا يمكن تغييره بعد بدء التنفيذ');
      }
    }
    if (dto.quantity !== undefined && Number(dto.quantity) !== Number(current.quantity) && (await this.stages.hasBookedWages(order.id))) {
      throw new BadRequestException('أجور مراحل منتهية مسجّلة على الكمية الحالية — تراجع عن المراحل المنتهية أولاً لتغيير الكمية');
    }
    if (dto.quantity !== undefined) order.quantity = dto.quantity;
    if (dto.orderDate) order.orderDate = dto.orderDate;
    if (dto.deliveryDate !== undefined) order.deliveryDate = dto.deliveryDate ?? null;
    if (dto.dimensions !== undefined) order.dimensions = dto.dimensions ?? null;
    if (dto.color !== undefined) order.color = dto.color ?? null;
    if (dto.material !== undefined) order.material = dto.material ?? null;
    if (dto.specifications !== undefined) order.specifications = dto.specifications ?? null;
    if (dto.manufacturingFee !== undefined) order.manufacturingFee = dto.manufacturingFee ?? 0;
    if (dto.factorySupplierId !== undefined) {
      order.factorySupplierId = dto.factorySupplierId ?? null;
      order.factorySupplierName = await this.supplierName(order.factorySupplierId, this.orderRepository.manager);
    }
    // In-house: no fee (an older order whose fee was already booked keeps it).
    if (!order.factorySupplierId && !order.feeJournalEntryId) order.manufacturingFee = 0;
    // A branch-restricted user cannot move a document to another branch.
    if (branchScope !== null) order.branchId = resolveWriteBranch(branchScope, order.branchId);
    else if (dto.branchId !== undefined) order.branchId = dto.branchId ?? null;
    if (dto.notes !== undefined) order.notes = dto.notes ?? null;
    order.updatedBy = actorId ?? null;

    const factoryChanged = dto.factorySupplierId !== undefined && (dto.factorySupplierId ?? null) !== current.factorySupplierId;
    const productChanged = !!dto.productId && dto.productId !== current.productId;
    if (dto.stagesStrictOrder !== undefined) order.stagesStrictOrder = dto.stagesStrictOrder;
    const saved = await this.orderRepository.save(order);
    // Internal production stages follow the order: factory ↔ in-house, a new product
    // (its route, while nothing started), or the list edited on the order.
    await this.dataSource.transaction(async (manager) => {
      if (factoryChanged) await this.stages.onFactoryChanged(saved, manager);
      if (productChanged && !dto.stages && !saved.factorySupplierId) {
        if (saved.stagesDone || saved.currentStageStatus === 'in_progress') {
          throw new BadRequestException('بدأت مراحل التصنيع — لا يمكن تغيير المنتج');
        }
        await this.stages.copyFromProduct(saved, manager);
      }
      if (dto.stages) await this.stages.replaceOrderStages(saved, dto.stages, manager);
    });
    // Replace the component list when provided (editable per order).
    if (dto.components) {
      await this.replaceComponents(order.id, order.productId, order.quantity, dto.components);
    }
    // Components / quantity / fee changed → the invoice line's cost follows the order.
    if (dto.components || dto.stages || dto.quantity !== undefined || dto.manufacturingFee !== undefined) {
      await this.production.syncEstimateAfterEdit(order.id, actorId);
    }
    return saved;
  }

  /** Replace an order's component lines transactionally. */
  private async replaceComponents(
    orderId: string,
    productId: string,
    orderQuantity: number,
    components: ManufacturingComponentDto[],
  ): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      // An order in progress holds its components → release the old lines' hold,
      // and hold the new lines (same rules as «بدء التنفيذ»).
      await this.production.releaseComponentsWithin(orderId, manager);
      await manager.getRepository(ManufacturingOrderComponent).delete({ manufacturingOrderId: orderId });
      const comps = await this.buildOrderComponents(productId, orderQuantity, components, manager);
      comps.forEach((c) => (c.manufacturingOrderId = orderId));
      if (comps.length) await manager.getRepository(ManufacturingOrderComponent).save(comps);
      await this.production.rereserveComponentsWithin(orderId, manager);
    });
  }

  /**
   * Plain status transitions (DONE). Starting execution and cancelling go
   * through ManufacturingProductionService because they post/reverse the
   * supplier fee.
   */
  async setStatus(
    id: string,
    status: ManufacturingOrderStatus,
    actorId?: string,
  ): Promise<ManufacturingOrder> {
    const order = await this.findOne(id);
    if (order.status === ManufacturingOrderStatus.CANCELLED) {
      throw new BadRequestException('لا يمكن تغيير حالة أمر ملغى');
    }
    if (status === ManufacturingOrderStatus.IN_PROGRESS && !order.startedAt) {
      order.startedAt = new Date();
    }
    // «منتهٍ» only closes an order whose production was executed (warehouse,
    // stock in, components out, cost). It can never stand in for production.
    if (status === ManufacturingOrderStatus.DONE && order.status !== ManufacturingOrderStatus.PRODUCED) {
      throw new BadRequestException('لا يمكن تحديد الأمر كمنتهٍ قبل تنفيذ الإنتاج — نفّذ الإنتاج أولاً من صفحة الأمر');
    }
    if (status === ManufacturingOrderStatus.DONE && !order.doneAt) {
      order.doneAt = new Date();
    }
    order.status = status;
    order.updatedBy = actorId ?? null;
    return this.orderRepository.save(order);
  }

  async remove(
    id: string,
    actorId?: string,
    branchScope: BranchScope = null,
  ): Promise<void> {
    const order = await this.findOne(id, branchScope);
    if (order.status !== ManufacturingOrderStatus.NEW) {
      throw new BadRequestException('لا يمكن حذف أمر بدأ تنفيذه — يمكن إلغاؤه بدلاً من ذلك');
    }
    if ((await directMaterialLinesOf(this.dataSource.manager, order.id)).length) {
      throw new BadRequestException('على هذا الأمر خامات مشتراة مباشرة — ألغِ الأمر بدلاً من حذفه (تنتقل الخامات للمخزن)');
    }
    await this.orderRepository.update(id, { deletedBy: actorId ?? null });
    await this.orderRepository.softDelete(id);
  }

  // =========================================================
  // READ
  // =========================================================
  async findAll(
    query: ManufacturingOrderQueryDto,
    branchScope: BranchScope = null,
  ): Promise<PaginatedResult<ManufacturingOrderListItem>> {
    const qb = this.orderRepository.createQueryBuilder('mo');
    this.applyListFilters(qb, query, branchScope);

    qb.orderBy('mo.orderDate', 'DESC').addOrderBy('mo.createdAt', 'DESC')
      .skip(query.skip).take(query.perPage);

    const [items, total] = await qb.getManyAndCount();
    const rows = await this.toListItems(items);
    return paginate(rows, total, query.page, query.perPage);
  }

  /** The list's filters, shared by the page query and the summary cards. */
  private applyListFilters(
    qb: ReturnType<Repository<ManufacturingOrder>['createQueryBuilder']>,
    query: ManufacturingOrderQueryDto,
    branchScope: BranchScope,
  ): void {
    // Branch-restricted users only ever see their own branch's documents.
    applyBranchScope(qb, 'mo.branchId', branchScope);
    if (query.search) {
      qb.andWhere(
        new Brackets((w) => {
          w.where('mo.orderNumber LIKE :s', { s: `%${query.search}%` })
            .orWhere('mo.sourceNumber LIKE :s', { s: `%${query.search}%` })
            .orWhere('mo.productName LIKE :s', { s: `%${query.search}%` });
        }),
      );
    }
    if (query.productId) qb.andWhere('mo.productId = :p', { p: query.productId });
    if (query.customerId) qb.andWhere('mo.customerId = :cu', { cu: query.customerId });
    if (query.factorySupplierId) qb.andWhere('mo.factorySupplierId = :fs', { fs: query.factorySupplierId });
    if (query.branchId) qb.andWhere('mo.branchId = :br', { br: query.branchId });
    if (query.status) qb.andWhere('mo.status = :st', { st: query.status });
    // The stage the product is at now (e.g. every order in «تنجيد»).
    if (query.currentStageId) qb.andWhere('mo.currentStageId = :cs', { cs: query.currentStageId });
    if (query.late) {
      qb.andWhere('mo.deliveryDate < :today', { today: todayIso() }).andWhere('mo.status IN (:...open)', { open: OPEN_STATUSES });
    }
    if (query.dateFrom) qb.andWhere('mo.orderDate >= :df', { df: query.dateFrom });
    if (query.dateTo) qb.andWhere('mo.orderDate <= :dt', { dt: query.dateTo });
  }

  /**
   * Analysis cards for the orders list, over EXACTLY the list's filters.
   * Fee totals exclude cancelled orders (same rule as the supplier statement),
   * unless a status filter is applied — then they total that status.
   * Lateness = past delivery date and still new / in progress (the list's rule).
   */
  async summary(query: ManufacturingOrderQueryDto, branchScope: BranchScope = null) {
    const qb = this.orderRepository.createQueryBuilder('mo');
    this.applyListFilters(qb, query, branchScope);
    const basis = query.status ?? 'active';
    const feeRow = query.status ? '1 = 1' : `mo.status <> 'cancelled'`;
    const raw = await qb
      .select('COUNT(*)', 'cnt')
      .addSelect(`SUM(CASE WHEN mo.status = 'new' THEN 1 ELSE 0 END)`, 'newCnt')
      .addSelect(`SUM(CASE WHEN mo.status = 'in_progress' THEN 1 ELSE 0 END)`, 'inProgress')
      .addSelect(`SUM(CASE WHEN mo.status = 'produced' THEN 1 ELSE 0 END)`, 'produced')
      .addSelect(`SUM(CASE WHEN mo.status = 'done' THEN 1 ELSE 0 END)`, 'done')
      .addSelect(`SUM(CASE WHEN mo.status = 'cancelled' THEN 1 ELSE 0 END)`, 'cancelled')
      .addSelect(
        `SUM(CASE WHEN mo.deliveryDate IS NOT NULL AND mo.deliveryDate < :sToday AND mo.status IN (:...sOpen) THEN 1 ELSE 0 END)`,
        'late',
      )
      .addSelect(`SUM(CASE WHEN mo.factorySupplierId IS NULL THEN 1 ELSE 0 END)`, 'internal')
      .addSelect(`SUM(CASE WHEN mo.factorySupplierId IS NOT NULL THEN 1 ELSE 0 END)`, 'external')
      .addSelect(`COALESCE(SUM(CASE WHEN ${feeRow} THEN mo.manufacturingFee ELSE 0 END), 0)`, 'fees')
      .addSelect(`COALESCE(SUM(CASE WHEN ${feeRow} AND mo.feeBookedAt IS NOT NULL THEN mo.manufacturingFee ELSE 0 END), 0)`, 'booked')
      .addSelect(`COALESCE(SUM(CASE WHEN ${feeRow} AND mo.factorySupplierId IS NOT NULL THEN mo.manufacturingFee ELSE 0 END), 0)`, 'externalFees')
      .addSelect(`COALESCE(SUM(CASE WHEN ${feeRow} THEN mo.quantity ELSE 0 END), 0)`, 'qty')
      .setParameters({ sToday: todayIso(), sOpen: OPEN_STATUSES })
      .getRawOne<Record<string, string | null>>();
    const n = (k: string) => Number(raw?.[k] ?? 0) || 0;
    return {
      basis,
      count: n('cnt'),
      newCount: n('newCnt'),
      inProgressCount: n('inProgress'),
      producedCount: n('produced'),
      doneCount: n('done'),
      cancelledCount: n('cancelled'),
      lateCount: n('late'),
      internalCount: n('internal'),
      externalCount: n('external'),
      totalQuantity: Math.round(n('qty') * 1000) / 1000,
      totalFees: round2(n('fees')),
      bookedFees: round2(n('booked')),
      externalFees: round2(n('externalFees')),
    };
  }

  /**
   * Everything a factory (supplier) has with us: open / late / produced orders,
   * their delivery state and the fees booked — the supplier-side statement.
   */
  async bySupplier(supplierId: string, branchScope: BranchScope = null): Promise<SupplierManufacturingStatement> {
    const qb = this.orderRepository.createQueryBuilder('mo').where('mo.factorySupplierId = :s', { s: supplierId });
    applyBranchScope(qb, 'mo.branchId', branchScope);
    const items = await qb.orderBy('mo.orderDate', 'DESC').addOrderBy('mo.createdAt', 'DESC').getMany();
    const orders = await this.toListItems(items);
    const summary = {
      ordersCount: orders.length,
      openCount: orders.filter((o) => OPEN_STATUSES.includes(o.status)).length,
      lateCount: orders.filter((o) => o.isLate).length,
      producedCount: orders.filter((o) => o.status === ManufacturingOrderStatus.PRODUCED).length,
      doneCount: orders.filter((o) => o.status === ManufacturingOrderStatus.DONE).length,
      totalFees: round2(orders.filter((o) => o.status !== ManufacturingOrderStatus.CANCELLED).reduce((s, o) => s + o.manufacturingFee, 0)),
      bookedFees: round2(orders.filter((o) => !!o.feeBookedAt && o.status !== ManufacturingOrderStatus.CANCELLED).reduce((s, o) => s + o.manufacturingFee, 0)),
    };
    return { summary, orders };
  }

  /** Supplier display name for the snapshot column (null when no factory / unknown id). */
  private async supplierName(
    supplierId: string | null,
    manager: { getRepository: EntityManager['getRepository'] },
  ): Promise<string | null> {
    if (!supplierId) return null;
    const s = await manager.getRepository(Supplier).findOne({ where: { id: supplierId }, select: { id: true, name: true } });
    return s?.name ?? null;
  }

  /** Orders edited before the name snapshot existed carry an id but no name — resolve in bulk. */
  private async fillSupplierNames(orders: ManufacturingOrder[]): Promise<void> {
    const missing = orders.filter((o) => o.factorySupplierId && !o.factorySupplierName);
    if (!missing.length) return;
    const ids = [...new Set(missing.map((o) => o.factorySupplierId!))];
    const suppliers = await this.orderRepository.manager.getRepository(Supplier).find({ where: { id: In(ids) }, select: { id: true, name: true } });
    const byId = new Map(suppliers.map((s) => [s.id, s.name]));
    for (const o of missing) o.factorySupplierName = byId.get(o.factorySupplierId!) ?? null;
  }

  /** Map entities to list rows, enriching with the delivered quantity + late flag. */
  private async toListItems(items: ManufacturingOrder[]): Promise<ManufacturingOrderListItem[]> {
    if (!items.length) return [];
    const delivered = new Map<string, number>();
    const rows = await this.orderRepository.manager
      .getRepository(SalesDeliveryItem)
      .createQueryBuilder('d')
      .select('d.manufacturingOrderId', 'orderId')
      .addSelect('COALESCE(SUM(d.deliveredQuantity), 0)', 'qty')
      .where('d.manufacturingOrderId IN (:...ids)', { ids: items.map((i) => i.id) })
      .groupBy('d.manufacturingOrderId')
      .getRawMany<{ orderId: string; qty: string }>();
    for (const r of rows) delivered.set(r.orderId, Number(r.qty) || 0);
    await this.fillSupplierNames(items);
    const today = todayIso();
    return items.map((i) => ({
      id: i.id,
      orderNumber: i.orderNumber,
      orderDate: i.orderDate,
      productId: i.productId,
      productName: i.productName,
      customerName: i.customerName,
      quantity: i.quantity,
      deliveryDate: i.deliveryDate,
      status: i.status,
      sourceNumber: i.sourceNumber,
      factorySupplierId: i.factorySupplierId,
      factorySupplierName: i.factorySupplierName,
      manufacturingFee: i.manufacturingFee,
      feeBookedAt: i.feeBookedAt,
      startedAt: i.startedAt,
      producedAt: i.producedAt,
      isLate: !!i.deliveryDate && i.deliveryDate < today && OPEN_STATUSES.includes(i.status),
      deliveredQuantity: delivered.get(i.id) ?? 0,
      currentStageId: i.currentStageId,
      currentStageName: i.currentStageName,
      currentStageStatus: i.currentStageStatus,
      stagesDone: i.stagesDone,
      stagesTotal: i.stagesTotal,
    }));
  }

  async findOne(id: string, branchScope: BranchScope = null): Promise<ManufacturingOrder> {
    const order = await this.orderRepository.findOne({ where: { id } });
    if (!order || !isWithinBranchScope(order.branchId, branchScope)) {
      throw new NotFoundException('لم يتم العثور على أمر التصنيع');
    }
    return order;
  }

  async findOneDetailed(id: string, branchScope: BranchScope = null): Promise<Record<string, unknown>> {
    const order = await this.findOne(id, branchScope);
    await this.fillSupplierNames([order]);
    const [branch, fiscalYear, users, components, invoiceLine, directMaterials] = await Promise.all([
      order.branchId ? this.branchRepository.findOne({ where: { id: order.branchId } }) : null,
      order.fiscalYearId ? this.fiscalYearRepository.findOne({ where: { id: order.fiscalYearId } }) : null,
      this.userNames([order.createdBy, order.updatedBy]),
      this.orderRepository.manager
        .getRepository(ManufacturingOrderComponent)
        .find({ where: { manufacturingOrderId: id }, order: { lineNumber: 'ASC' } }),
      // The linked sales-invoice line carries the selling price → drives profit.
      order.salesInvoiceItemId
        ? this.orderRepository.manager
            .getRepository(SalesInvoiceItem)
            .findOne({ where: { id: order.salesInvoiceItemId } })
        : null,
      // Raw material bought straight onto the order (posted purchase lines).
      directMaterialLinesOf(this.dataSource.manager, id),
    ]);
    return {
      ...order,
      branchName: branch?.name ?? null,
      fiscalYearName: fiscalYear?.name ?? null,
      createdByName: users.get(order.createdBy ?? '') ?? null,
      components,
      directMaterials,
      stages: await this.stages.listForOrder(id),
      // Selling side (from the sales invoice) for the profit view.
      sellingUnitPrice: invoiceLine?.unitPrice ?? null,
      sellingNet: invoiceLine?.netBeforeTax ?? null,
    };
  }

  // =========================================================
  // HELPERS
  // =========================================================
  private async getEditable(id: string, branchScope: BranchScope = null): Promise<ManufacturingOrder> {
    const order = await this.findOne(id, branchScope);
    if (
      order.status === ManufacturingOrderStatus.PRODUCED ||
      order.status === ManufacturingOrderStatus.DONE ||
      order.status === ManufacturingOrderStatus.CANCELLED
    ) {
      throw new BadRequestException('لا يمكن تعديل أمر تم إنتاجه أو منتهٍ أو ملغى');
    }
    return order;
  }

  private async resolveFiscalYear(fiscalYearId: string | null): Promise<FiscalYear> {
    if (fiscalYearId) {
      const fy = await this.fiscalYearRepository.findOne({ where: { id: fiscalYearId } });
      if (!fy) throw new NotFoundException('السنة المالية غير موجودة');
      return fy;
    }
    const latest = await this.fiscalYearRepository.findOne({
      where: {},
      order: { startDate: 'DESC' },
    });
    if (!latest) throw new BadRequestException('لا توجد سنة مالية — يجب إنشاء سنة مالية أولاً');
    return latest;
  }

  private async userNames(ids: Array<string | null | undefined>): Promise<Map<string, string>> {
    const unique = [...new Set(ids.filter((v): v is string => !!v))];
    if (!unique.length) return new Map();
    const users = await this.userRepository.find({ where: { id: In(unique) } });
    return new Map(users.map((u): [string, string] => [u.id, u.fullName]));
  }

  /**
   * Create a manufacturing order from a sales-invoice manufacturing line,
   * joining the caller's transaction. Numbered with the invoice's fiscal year.
   */
  async createFromInvoiceLine(
    input: ManufacturingFromInvoiceInput,
    manager: EntityManager,
  ): Promise<ManufacturingOrder> {
    const fiscalYear = await this.resolveFiscalYearIn(input.fiscalYearId, manager);
    const orderNumber = await this.sequenceService.nextDocumentNumber('MO', fiscalYear, manager);
    const repo = manager.getRepository(ManufacturingOrder);
    // Use the invoice line's BOM when provided (entered PER UNIT, scaled below),
    // otherwise copy the product's default BOM (per-unit × order quantity).
    const components = await this.buildOrderComponents(
      input.productId,
      input.quantity,
      // Invoice-line components are entered PER UNIT (the spec dialog's "الكمية/وحدة"),
      // so scale them by the ordered quantity — exactly like the product BOM path.
      input.components?.length
        ? input.components.map((c) => ({ ...c, quantity: round3(c.quantity * (input.quantity || 1)) }))
        : undefined,
      manager,
    );
    const saved = await repo.save(
      repo.create({
        orderNumber,
        orderDate: input.orderDate,
        productId: input.productId,
        productName: input.productName,
        customerId: input.customerId,
        customerName: input.customerName,
        quantity: input.quantity,
        deliveryDate: input.deliveryDate,
        dimensions: input.dimensions,
        color: input.color,
        material: input.material,
        specifications: input.specifications,
        factorySupplierId: input.factorySupplierId ?? null,
        factorySupplierName: await this.supplierName(input.factorySupplierId ?? null, manager),
        manufacturingFee: input.factorySupplierId ? round2(input.manufacturingFee ?? 0) : 0,
        status: ManufacturingOrderStatus.NEW,
        branchId: input.branchId,
        fiscalYearId: fiscalYear.id,
        accountingPeriodId: input.accountingPeriodId ?? null,
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        sourceNumber: input.sourceNumber,
        salesInvoiceItemId: input.salesInvoiceItemId ?? null,
        components,
        createdBy: input.actorId ?? null,
      }),
    );
    await this.stages.copyFromProduct(saved, manager);
    return saved;
  }

  /**
   * Build a manufacturing order's component lines. Uses the explicit lines when
   * provided (total quantity as entered), otherwise copies the product's default
   * BOM scaled by the order quantity (BOM is per-unit).
   */
  private async buildOrderComponents(
    productId: string,
    orderQuantity: number,
    explicit: ManufacturingComponentDto[] | undefined,
    manager: EntityManager,
  ): Promise<ManufacturingOrderComponent[]> {
    const compRepo = manager.getRepository(ManufacturingOrderComponent);
    let source: { componentProductId: string; quantity: number; warehouseId: string | null }[];
    if (explicit?.length) {
      source = explicit.map((c) => ({
        componentProductId: c.componentProductId,
        quantity: c.quantity,
        warehouseId: c.warehouseId ?? null,
      }));
    } else {
      const bom = await manager
        .getRepository(ProductComponent)
        .find({ where: { parentProductId: productId } });
      source = bom.map((b) => ({
        componentProductId: b.componentProductId,
        quantity: round3(b.quantity * orderQuantity),
        warehouseId: null,
      }));
    }
    if (!source.length) return [];
    const products = await manager.getRepository(Product).find({
      where: { id: In(source.map((s) => s.componentProductId)) },
      relations: { unit: true },
    });
    const pMap = new Map(products.map((p): [string, Product] => [p.id, p]));
    return source.map((s, i) =>
      compRepo.create({
        lineNumber: i + 1,
        componentProductId: s.componentProductId,
        componentProductName: pMap.get(s.componentProductId)?.name ?? null,
        unitName: pMap.get(s.componentProductId)?.unit?.name ?? null,
        quantity: s.quantity,
        warehouseId: s.warehouseId,
      }),
    );
  }

  private async resolveFiscalYearIn(
    fiscalYearId: string | null,
    manager: EntityManager,
  ): Promise<FiscalYear> {
    const repo = manager.getRepository(FiscalYear);
    if (fiscalYearId) {
      const fy = await repo.findOne({ where: { id: fiscalYearId } });
      if (fy) return fy;
    }
    const latest = await repo.findOne({ where: {}, order: { startDate: 'DESC' } });
    if (!latest) throw new BadRequestException('لا توجد سنة مالية');
    return latest;
  }
}

function round3(v: number): number {
  return Math.round((v + Number.EPSILON) * 1000) / 1000;
}

function round2(v: number): number {
  return Math.round((v + Number.EPSILON) * 100) / 100;
}
