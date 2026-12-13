import { assertWholeQuantities } from '../unit/unit-quantity.check';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { BranchScope, applyBranchScope, isWithinBranchScope, resolveWriteBranch } from "../../common/utils/branch-scope.util";
import { Brackets, DataSource, EntityManager, In, Repository } from 'typeorm';
import { StockTransfer } from './entities/stock-transfer.entity';
import { StockTransferItem } from './entities/stock-transfer-item.entity';
import { StockTransferStatus } from './enums/stock-transfer.enum';
import { CreateStockTransferDto, StockTransferItemDto } from './dto/create-stock-transfer.dto';
import { UpdateStockTransferDto } from './dto/update-stock-transfer.dto';
import { StockTransferQueryDto } from './dto/stock-transfer-query.dto';
import { ReverseStockTransferDto } from './dto/reverse-stock-transfer.dto';
import { Product } from '../product/entities/product.entity';
import { Unit } from '../unit/entities/unit.entity';
import { Warehouse } from '../warehouse/entities/warehouse.entity';
import { FiscalYear } from '../fiscal-year/entities/fiscal-year.entity';
import { User } from '../user/entities/user.entity';
import { StockLineInput, StockService } from '../stock/stock.service';
import { WarehouseStock } from '../stock/entities/warehouse-stock.entity';
import { StockMovementType } from '../stock/enums/stock.enum';
import { SequenceService } from '../sequence/sequence.service';
import { paginate } from '../../common/utils/pagination.util';
import { PaginatedResult } from '../../common/interfaces/api-response.interface';

export interface StockTransferListItem {
  id: string;
  transferNumber: string | null;
  transferDate: string;
  fromWarehouseId: string;
  fromWarehouseName: string | null;
  toWarehouseId: string;
  toWarehouseName: string | null;
  itemsCount: number;
  totalValue: number;
  status: StockTransferStatus;
}

function round2(v: number): number {
  return Math.round((v + Number.EPSILON) * 100) / 100;
}
const round3 = (v: number): number => Math.round((v + Number.EPSILON) * 1000) / 1000;

@Injectable()
export class StockTransferService {
  constructor(
    @InjectRepository(StockTransfer)
    private readonly repository: Repository<StockTransfer>,
    @InjectRepository(Product)
    private readonly productRepository: Repository<Product>,
    @InjectRepository(Unit)
    private readonly unitRepository: Repository<Unit>,
    @InjectRepository(Warehouse)
    private readonly warehouseRepository: Repository<Warehouse>,
    @InjectRepository(FiscalYear)
    private readonly fiscalYearRepository: Repository<FiscalYear>,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    private readonly stockService: StockService,
    private readonly sequenceService: SequenceService,
    private readonly dataSource: DataSource,
  ) {}

  // =========================================================
  // CREATE / UPDATE / DELETE (DRAFT)
  // =========================================================
  async create(
    dto: CreateStockTransferDto,
    actorId?: string,
    branchScope: BranchScope = null,
  ): Promise<StockTransfer> {
    await this.assertRefs(dto);
    const transfer = this.repository.create({
      transferNumber: null,
      transferDate: dto.transferDate,
      fromWarehouseId: dto.fromWarehouseId,
      toWarehouseId: dto.toWarehouseId,
      fiscalYearId: dto.fiscalYearId,
      // A branch-restricted user's documents are forced onto their own branch.
      branchId: resolveWriteBranch(branchScope, dto.branchId),
      status: StockTransferStatus.DRAFT,
      notes: dto.notes ?? null,
      createdBy: actorId ?? null,
      items: await this.buildItems(dto.items),
    });
    return this.repository.save(transfer);
  }

  async update(
    id: string,
    dto: UpdateStockTransferDto,
    actorId?: string,
    branchScope: BranchScope = null,
  ): Promise<StockTransfer> {
    const transfer = await this.getEditableDraft(id, branchScope);
    if (dto.transferDate) transfer.transferDate = dto.transferDate;
    if (dto.fromWarehouseId) transfer.fromWarehouseId = dto.fromWarehouseId;
    if (dto.toWarehouseId) transfer.toWarehouseId = dto.toWarehouseId;
    if (dto.fiscalYearId) transfer.fiscalYearId = dto.fiscalYearId;
    // A branch-restricted user cannot move a document to another branch.
    if (branchScope !== null) transfer.branchId = resolveWriteBranch(branchScope, transfer.branchId);
    else if (dto.branchId !== undefined) transfer.branchId = dto.branchId ?? null;
    if (dto.notes !== undefined) transfer.notes = dto.notes ?? null;
    await this.assertRefs({ fromWarehouseId: transfer.fromWarehouseId, toWarehouseId: transfer.toWarehouseId });

    return this.dataSource.transaction(async (manager) => {
      if (dto.items) {
        await manager.delete(StockTransferItem, { stockTransferId: id });
        transfer.items = await this.buildItems(dto.items);
      }
      transfer.updatedBy = actorId ?? null;
      return manager.getRepository(StockTransfer).save(transfer);
    });
  }

  async remove(
    id: string,
    actorId?: string,
    branchScope: BranchScope = null,
  ): Promise<void> {
    await this.getEditableDraft(id, branchScope);
    await this.repository.update(id, { deletedBy: actorId ?? null });
    await this.repository.softDelete(id);
  }

  // =========================================================
  // POST / REVERSE
  // =========================================================
  async post(id: string, actorId?: string, branchScope: BranchScope = null): Promise<StockTransfer> {
    return this.dataSource.transaction(async (manager) => {
      const transfer = await this.lock(manager, id);
      if (!isWithinBranchScope(transfer.branchId, branchScope)) {
        throw new NotFoundException('لم يتم العثور على التحويل');
      }
      if (transfer.status !== StockTransferStatus.DRAFT) {
        throw new BadRequestException('لا يمكن ترحيل تحويل غير مسودة');
      }
      if (!transfer.items?.length) throw new BadRequestException('لا يمكن ترحيل تحويل بدون أصناف');
      if (transfer.fromWarehouseId === transfer.toWarehouseId) {
        throw new BadRequestException('المخزن المصدر والوجهة لا يمكن أن يكونا نفس المخزن');
      }

      const fiscalYear = await manager.getRepository(FiscalYear).findOne({ where: { id: transfer.fiscalYearId } });
      if (!fiscalYear) throw new NotFoundException('السنة المالية غير موجودة');
      const number = await this.sequenceService.nextDocumentNumber('TRF', fiscalYear, manager);

      let totalValue = 0;
      for (const item of transfer.items) {
        // Issue from source (locked, availability-checked) at its avg cost.
        const issued = await this.stockService.issue(
          [{
            warehouseId: transfer.fromWarehouseId,
            productId: item.productId,
            productName: item.productName ?? undefined,
            quantity: item.quantity,
          }],
          manager,
          // Goods reserved for posted, undelivered sales invoices can't be moved away.
          { ...this.opts(number, transfer, actorId, StockMovementType.TRANSFER), respectReservations: true },
        );
        const unitCost = issued[0].unitCost;
        item.unitCost = unitCost;
        totalValue = round2(totalValue + issued[0].totalCost);
        // Receive into destination at the same cost.
        await this.stockService.receive(
          [{ warehouseId: transfer.toWarehouseId, productId: item.productId, quantity: item.quantity, unitCost }],
          manager,
          this.opts(number, transfer, actorId, StockMovementType.TRANSFER),
        );
      }

      transfer.transferNumber = number;
      transfer.status = StockTransferStatus.POSTED;
      transfer.totalValue = totalValue;
      transfer.postedAt = new Date();
      transfer.postedBy = actorId ?? null;
      transfer.updatedBy = actorId ?? null;

      await manager.getRepository(StockTransfer).save(transfer);
      return this.reload(manager, id);
    });
  }

  async reverse(id: string, dto: ReverseStockTransferDto, actorId?: string, branchScope: BranchScope = null): Promise<StockTransfer> {
    return this.dataSource.transaction(async (manager) => {
      const transfer = await this.lock(manager, id);
      if (!isWithinBranchScope(transfer.branchId, branchScope)) {
        throw new NotFoundException('لم يتم العثور على التحويل');
      }
      if (transfer.status === StockTransferStatus.REVERSED) {
        throw new ConflictException('التحويل معكوس بالفعل');
      }
      if (transfer.status !== StockTransferStatus.POSTED) {
        throw new BadRequestException('لا يمكن عكس تحويل غير مُرحّل');
      }
      // The goods must still be free in the destination warehouse — not sold,
      // moved on, or reserved for a customer since they arrived.
      await this.assertReturnable(transfer, manager);
      for (const item of transfer.items) {
        // Take back from destination at the cost they were moved at (not the
        // destination's current average) and return to source at that cost.
        await this.stockService.issue(
          [{
            warehouseId: transfer.toWarehouseId,
            productId: item.productId,
            productName: item.productName ?? undefined,
            quantity: item.quantity,
            exactUnitCost: item.unitCost,
          }],
          manager,
          { ...this.opts(transfer.transferNumber, transfer, actorId, StockMovementType.TRANSFER, dto.reversalDate), respectReservations: true },
        );
        await this.stockService.receive(
          [{ warehouseId: transfer.fromWarehouseId, productId: item.productId, quantity: item.quantity, unitCost: item.unitCost }],
          manager,
          this.opts(transfer.transferNumber, transfer, actorId, StockMovementType.TRANSFER, dto.reversalDate),
        );
      }

      transfer.status = StockTransferStatus.REVERSED;
      transfer.reversedAt = new Date();
      transfer.reversedBy = actorId ?? null;
      transfer.reversalReason = dto.reason;
      transfer.updatedBy = actorId ?? null;

      await manager.getRepository(StockTransfer).save(transfer);
      return this.reload(manager, id);
    });
  }

  // =========================================================
  // READ
  // =========================================================
  async findAll(
    query: StockTransferQueryDto,
    branchScope: BranchScope = null,
  ): Promise<PaginatedResult<StockTransferListItem>> {
    const qb = this.repository.createQueryBuilder('t').leftJoinAndSelect('t.items', 'items');
    this.applyListFilters(qb, query, branchScope);
    qb.orderBy('t.transferDate', 'DESC').addOrderBy('t.createdAt', 'DESC')
      .skip(query.skip).take(query.perPage);

    const [items, total] = await qb.getManyAndCount();
    const names = await this.nameMap(
      this.warehouseRepository,
      items.flatMap((t) => [t.fromWarehouseId, t.toWarehouseId]),
    );
    const rows: StockTransferListItem[] = items.map((t) => ({
      id: t.id,
      transferNumber: t.transferNumber,
      transferDate: t.transferDate,
      fromWarehouseId: t.fromWarehouseId,
      fromWarehouseName: names.get(t.fromWarehouseId) ?? null,
      toWarehouseId: t.toWarehouseId,
      toWarehouseName: names.get(t.toWarehouseId) ?? null,
      itemsCount: t.items?.length ?? 0,
      totalValue: t.totalValue,
      status: t.status,
    }));
    return paginate(rows, total, query.page, query.perPage);
  }

  /** The list's filters, shared by the page query and the summary cards. */
  private applyListFilters(
    qb: ReturnType<Repository<StockTransfer>['createQueryBuilder']>,
    query: StockTransferQueryDto,
    branchScope: BranchScope,
  ): void {
    // Branch-restricted users only ever see their own branch's documents.
    applyBranchScope(qb, 't.branchId', branchScope);
    if (query.search) qb.andWhere('t.transferNumber LIKE :s', { s: `%${query.search}%` });
    if (query.warehouseId) {
      qb.andWhere(
        new Brackets((w) => {
          w.where('t.fromWarehouseId = :wid', { wid: query.warehouseId }).orWhere('t.toWarehouseId = :wid', {
            wid: query.warehouseId,
          });
        }),
      );
    }
    if (query.productId) {
      qb.andWhere(
        'EXISTS (SELECT 1 FROM stock_transfer_items fx WHERE fx.stock_transfer_id = t.id AND fx.product_id = :fpid AND fx.deleted_at IS NULL)',
        { fpid: query.productId },
      );
    }
    if (query.fiscalYearId) qb.andWhere('t.fiscalYearId = :fy', { fy: query.fiscalYearId });
    if (query.status) qb.andWhere('t.status = :st', { st: query.status });
    if (query.dateFrom) qb.andWhere('t.transferDate >= :df', { df: query.dateFrom });
    if (query.dateTo) qb.andWhere('t.transferDate <= :dt', { dt: query.dateTo });
  }

  /**
   * Analysis cards for the transfers list, over EXACTLY the list's filters.
   * Quantities/values count posted transfers only (drafts move nothing and are
   * costed at posting), unless a status filter is applied.
   */
  async summary(query: StockTransferQueryDto, branchScope: BranchScope = null) {
    const basis = query.status ?? StockTransferStatus.POSTED;

    const headQb = this.repository.createQueryBuilder('t');
    this.applyListFilters(headQb, query, branchScope);
    const head = await headQb
      .select('COUNT(*)', 'cnt')
      .addSelect(`SUM(CASE WHEN t.status = 'draft' THEN 1 ELSE 0 END)`, 'drafts')
      .addSelect(`SUM(CASE WHEN t.status = 'posted' THEN 1 ELSE 0 END)`, 'posted')
      .addSelect(`SUM(CASE WHEN t.status = 'reversed' THEN 1 ELSE 0 END)`, 'reversed')
      .addSelect(`COALESCE(SUM(CASE WHEN t.status = :basis THEN t.totalValue ELSE 0 END), 0)`, 'value')
      .setParameter('basis', basis)
      .getRawOne<Record<string, string | null>>();

    const lineQb = this.repository.createQueryBuilder('t').innerJoin('t.items', 'it');
    this.applyListFilters(lineQb, query, branchScope);
    // Product filter → quantities/value of that product's lines only.
    if (query.productId) lineQb.andWhere('it.productId = :lpid', { lpid: query.productId });
    const lines = await lineQb
      .select(`COALESCE(SUM(CASE WHEN t.status = :basis THEN it.quantity ELSE 0 END), 0)`, 'qty')
      .addSelect(`COUNT(DISTINCT CASE WHEN t.status = :basis THEN it.productId END)`, 'products')
      .addSelect(`COALESCE(SUM(CASE WHEN t.status = :basis THEN it.quantity * it.unitCost ELSE 0 END), 0)`, 'value')
      .setParameter('basis', basis)
      .getRawOne<Record<string, string | null>>();

    const h = (k: string) => Number(head?.[k] ?? 0) || 0;
    const l = (k: string) => Number(lines?.[k] ?? 0) || 0;
    return {
      basis,
      count: h('cnt'),
      draftCount: h('drafts'),
      postedCount: h('posted'),
      reversedCount: h('reversed'),
      totalQuantity: Math.round(l('qty') * 1000) / 1000,
      productsCount: l('products'),
      totalValue: round2(query.productId ? l('value') : h('value')),
    };
  }

  async findOne(id: string, branchScope: BranchScope = null): Promise<StockTransfer> {
    const transfer = await this.repository.findOne({
      where: { id },
      relations: { items: true },
      order: { items: { lineNumber: 'ASC' } },
    });
    if (!transfer || !isWithinBranchScope(transfer.branchId, branchScope)) {
      throw new NotFoundException('لم يتم العثور على التحويل');
    }
    return transfer;
  }

  async findOneDetailed(id: string, branchScope: BranchScope = null): Promise<Record<string, unknown>> {
    const t = await this.findOne(id, branchScope);
    const [names, fiscalYear, users] = await Promise.all([
      this.nameMap(this.warehouseRepository, [t.fromWarehouseId, t.toWarehouseId]),
      this.fiscalYearRepository.findOne({ where: { id: t.fiscalYearId } }),
      this.userNames([t.createdBy, t.postedBy, t.reversedBy]),
    ]);
    return {
      ...t,
      fromWarehouseName: names.get(t.fromWarehouseId) ?? null,
      toWarehouseName: names.get(t.toWarehouseId) ?? null,
      fiscalYearName: fiscalYear?.name ?? null,
      createdByName: users.get(t.createdBy ?? '') ?? null,
      postedByName: users.get(t.postedBy ?? '') ?? null,
      reversedByName: users.get(t.reversedBy ?? '') ?? null,
    };
  }

  // =========================================================
  // HELPERS
  // =========================================================
  private opts(
    number: string | null,
    transfer: StockTransfer,
    actorId: string | undefined,
    movementType: StockMovementType,
    date?: string,
  ) {
    return {
      movementType,
      sourceType: 'stock_transfer',
      sourceId: transfer.id,
      sourceNumber: number,
      movementDate: date ?? transfer.transferDate,
      actorId,
    };
  }

  private async buildItems(dtos: StockTransferItemDto[]): Promise<StockTransferItem[]> {
    await assertWholeQuantities(this.dataSource.manager, dtos);
    const ids = [...new Set(dtos.map((d) => d.productId))];
    const products = await this.productRepository.find({ where: { id: In(ids) } });
    const byId = new Map(products.map((p): [string, Product] => [p.id, p]));
    const unitIds = [...new Set(products.map((p) => p.unitId).filter((v): v is string => !!v))];
    const units = unitIds.length ? await this.unitRepository.find({ where: { id: In(unitIds) } }) : [];
    const unitById = new Map(units.map((u): [string, Unit] => [u.id, u]));
    return dtos.map((d, index) => {
      const p = byId.get(d.productId);
      if (!p) throw new BadRequestException('أحد المنتجات غير موجود');
      if (!p.trackInventory) throw new BadRequestException(`المنتج "${p.name}" ليس صنفاً مخزنياً`);
      const item = new StockTransferItem();
      item.lineNumber = index + 1;
      item.productId = d.productId;
      item.productCode = p.code;
      item.productName = p.name;
      item.unitName = p.unitId ? unitById.get(p.unitId)?.name ?? null : null;
      item.quantity = d.quantity;
      item.unitCost = 0;
      return item;
    });
  }

  private async getEditableDraft(id: string, branchScope: BranchScope = null): Promise<StockTransfer> {
    const t = await this.findOne(id, branchScope);
    if (t.status !== StockTransferStatus.DRAFT) {
      throw new BadRequestException('لا يمكن تعديل أو حذف تحويل مُرحّل — استخدم العكس');
    }
    return t;
  }

  private async assertRefs(dto: { fromWarehouseId: string; toWarehouseId: string }): Promise<void> {
    if (dto.fromWarehouseId === dto.toWarehouseId) {
      throw new BadRequestException('المخزن المصدر والوجهة لا يمكن أن يكونا نفس المخزن');
    }
    const count = await this.warehouseRepository.count({ where: { id: In([dto.fromWarehouseId, dto.toWarehouseId]) } });
    if (count < 2) throw new NotFoundException('أحد المخازن غير موجود');
  }

  /**
   * A transfer can only be undone while its goods are still free in the
   * destination warehouse: on hand minus what is reserved for customers'
   * invoices / production, summed per product (a product may sit on several
   * lines). Rows are locked so a concurrent sale can't slip in between.
   */
  private async assertReturnable(transfer: StockTransfer, manager: EntityManager): Promise<void> {
    const needed = new Map<string, { qty: number; name: string }>();
    for (const i of transfer.items) {
      const cur = needed.get(i.productId);
      needed.set(i.productId, { qty: round3((cur?.qty ?? 0) + Number(i.quantity)), name: i.productName ?? cur?.name ?? '' });
    }
    const repo = manager.getRepository(WarehouseStock);
    for (const [productId, { qty, name }] of needed) {
      const row = await repo.findOne({
        where: { warehouseId: transfer.toWarehouseId, productId },
        lock: { mode: 'pessimistic_write' },
      });
      const available = round3((Number(row?.quantity) || 0) - Math.max(0, Number(row?.reservedQuantity) || 0));
      if (available + 1e-6 < qty) {
        throw new BadRequestException(
          `لا يمكن عكس التحويل لأن المتاح من «${name}» في المخزن المحوَّل إليه ${Math.max(0, available)} فقط والمطلوب إرجاعه ${qty}`,
        );
      }
    }
  }

  private async lock(manager: EntityManager, id: string): Promise<StockTransfer> {
    const t = await manager.findOne(StockTransfer, {
      where: { id },
      relations: { items: true },
      order: { items: { lineNumber: 'ASC' } },
      lock: { mode: 'pessimistic_write' },
    });
    if (!t) throw new NotFoundException('لم يتم العثور على التحويل');
    return t;
  }

  private reload(manager: EntityManager, id: string): Promise<StockTransfer> {
    return manager.findOne(StockTransfer, {
      where: { id },
      relations: { items: true },
      order: { items: { lineNumber: 'ASC' } },
    }) as Promise<StockTransfer>;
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
