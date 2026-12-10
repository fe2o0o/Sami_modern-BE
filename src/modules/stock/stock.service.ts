import { BadRequestException, Injectable } from '@nestjs/common';
import { categorySubtreeIds } from '../product-category/category-subtree.util';
import { InjectRepository } from '@nestjs/typeorm';
import { BranchScope, applyBranchScope, isWithinBranchScope, resolveWriteBranch } from "../../common/utils/branch-scope.util";
import { EntityManager, Repository } from 'typeorm';
import { WarehouseStock } from './entities/warehouse-stock.entity';
import { Warehouse } from '../warehouse/entities/warehouse.entity';
import { StockMovement } from './entities/stock-movement.entity';
import { StockDirection, StockMovementType } from './enums/stock.enum';
import { StockMovementQueryDto } from './dto/stock-movement-query.dto';
import { StockQueryDto } from './dto/stock-query.dto';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';
import { PaginatedResult } from '../../common/interfaces/api-response.interface';
import { paginate } from '../../common/utils/pagination.util';

/** One opening stock line to apply. */
export interface OpeningStockItem {
  warehouseId: string;
  productId: string;
  quantity: number;
  unitCost: number;
  notes?: string | null;
}

export interface ApplyOpeningOptions {
  movementDate: string;
  sourceId: string;
  actorId?: string | null;
}

/** A line to issue (OUT) or receive (IN) through the generic stock methods. */
export interface StockLineInput {
  warehouseId: string;
  productId: string;
  /** Only used for the oversell error message. */
  productName?: string;
  quantity: number;
  /** Required for `receive` (the incoming cost). Ignored by `issue`. */
  unitCost?: number;
  /**
   * `issue` only: leave at THIS cost instead of the warehouse average (a unit
   * whose cost is known — a manufactured product leaves at its order's cost).
   * The remaining units' average is recomputed without it, so the stock value
   * stays equal to what is left.
   */
  exactUnitCost?: number;
}

export interface IssueOptions {
  movementType: StockMovementType;
  sourceType: string;
  sourceId: string;
  sourceNumber?: string | null;
  movementDate: string;
  actorId?: string | null;
  /** Allow the balance to go negative (reversal into an emptied warehouse). */
  allowNegative?: boolean;
  /**
   * Only FREE stock may be issued: quantity − reservedQuantity. Use for moves
   * that must not consume goods already promised to posted, undelivered sales
   * invoices (transfers, standalone delivery notes, manufacturing components).
   * Invoice-linked deliveries leave this off — they consume their OWN reservation.
   */
  respectReservations?: boolean;
}

export type ReceiveOptions = IssueOptions;

/** What an issued line actually cost (weighted-average at issue time). */
export interface IssuedLine {
  warehouseId: string;
  productId: string;
  quantity: number;
  unitCost: number;
  totalCost: number;
}

@Injectable()
export class StockService {
  constructor(
    @InjectRepository(WarehouseStock)
    private readonly stockRepository: Repository<WarehouseStock>,
    @InjectRepository(StockMovement)
    private readonly movementRepository: Repository<StockMovement>,
  ) {}

  /** Paginated stock-movements ledger (enriched with product + warehouse). */
  async findMovements(
    query: StockMovementQueryDto,
    branchScope: BranchScope = null,
  ): Promise<PaginatedResult<StockMovement>> {
    const qb = this.movementRepository
      .createQueryBuilder('m')
      .leftJoinAndSelect('m.product', 'product')
      .leftJoinAndSelect('m.warehouse', 'warehouse');

    this.applyMovementFilters(qb, query, branchScope);

    qb.orderBy('m.movementDate', 'DESC').addOrderBy('m.createdAt', 'DESC')
      .skip(query.skip).take(query.perPage);

    const [items, total] = await qb.getManyAndCount();
    return paginate(items, total, query.page, query.perPage);
  }

  /**
   * The movements ledger's filters, shared by the page query and the summary
   * cards. Expects the `product` and `warehouse` aliases to be joined on `m`.
   */
  private applyMovementFilters(
    qb: ReturnType<Repository<StockMovement>['createQueryBuilder']>,
    query: StockMovementQueryDto,
    branchScope: BranchScope,
  ): void {
    // Branch-restricted users only see movements in their own branch's warehouses.
    applyBranchScope(qb, 'warehouse.branchId', branchScope);
    if (query.warehouseId) qb.andWhere('m.warehouseId = :wh', { wh: query.warehouseId });
    if (query.productId) qb.andWhere('m.productId = :pid', { pid: query.productId });
    if (query.direction) qb.andWhere('m.direction = :dir', { dir: query.direction });
    if (query.movementType) qb.andWhere('m.movementType = :mt', { mt: query.movementType });
    if (query.dateFrom) qb.andWhere('m.movementDate >= :df', { df: query.dateFrom });
    if (query.dateTo) qb.andWhere('m.movementDate <= :dt', { dt: query.dateTo });
    if (query.search) {
      qb.andWhere('(product.code LIKE :s OR product.name LIKE :s OR m.sourceNumber LIKE :s)', {
        s: `%${query.search}%`,
      });
    }
  }

  /**
   * Analysis cards for the movements ledger, over EXACTLY the ledger's filters.
   * Movements are immutable facts (no draft state), so every matching row counts.
   * Values are quantity x the movement's recorded unit cost.
   */
  async movementsSummary(query: StockMovementQueryDto, branchScope: BranchScope = null) {
    const qb = this.movementRepository
      .createQueryBuilder('m')
      .leftJoin('m.product', 'product')
      .leftJoin('m.warehouse', 'warehouse');
    this.applyMovementFilters(qb, query, branchScope);
    const raw = await qb
      .select('COUNT(*)', 'cnt')
      .addSelect(`SUM(CASE WHEN m.direction = 'in' THEN 1 ELSE 0 END)`, 'inCnt')
      .addSelect(`SUM(CASE WHEN m.direction = 'out' THEN 1 ELSE 0 END)`, 'outCnt')
      .addSelect(`COALESCE(SUM(CASE WHEN m.direction = 'in' THEN m.quantity ELSE 0 END), 0)`, 'qtyIn')
      .addSelect(`COALESCE(SUM(CASE WHEN m.direction = 'out' THEN m.quantity ELSE 0 END), 0)`, 'qtyOut')
      .addSelect(`COALESCE(SUM(CASE WHEN m.direction = 'in' THEN m.quantity * m.unitCost ELSE 0 END), 0)`, 'valIn')
      .addSelect(`COALESCE(SUM(CASE WHEN m.direction = 'out' THEN m.quantity * m.unitCost ELSE 0 END), 0)`, 'valOut')
      .addSelect('COUNT(DISTINCT m.productId)', 'products')
      .getRawOne<Record<string, string | null>>();
    const n = (k: string) => Number(raw?.[k] ?? 0) || 0;
    const quantityIn = round3(n('qtyIn'));
    const quantityOut = round3(n('qtyOut'));
    const valueIn = round2(n('valIn'));
    const valueOut = round2(n('valOut'));
    return {
      count: n('cnt'),
      inCount: n('inCnt'),
      outCount: n('outCnt'),
      productsCount: n('products'),
      quantityIn,
      quantityOut,
      netQuantity: round3(quantityIn - quantityOut),
      valueIn,
      valueOut,
      netValue: round2(valueIn - valueOut),
    };
  }

  /**
   * Apply opening stock inside the caller's transaction: record an IN movement
   * per line and upsert the running warehouse balance (weighted-average cost).
   */
  async applyOpening(
    items: OpeningStockItem[],
    manager: EntityManager,
    opts: ApplyOpeningOptions,
  ): Promise<void> {
    await this.assertNotFrozen(items, manager);
    const movementRepo = manager.getRepository(StockMovement);
    const stockRepo = manager.getRepository(WarehouseStock);

    for (const item of items) {
      const quantity = item.quantity || 0;
      const unitCost = item.unitCost || 0;

      await movementRepo.save(
        movementRepo.create({
          warehouseId: item.warehouseId,
          productId: item.productId,
          direction: StockDirection.IN,
          movementType: StockMovementType.OPENING,
          quantity,
          unitCost,
          movementDate: opts.movementDate,
          sourceType: 'opening_balance',
          sourceId: opts.sourceId,
          notes: item.notes ?? null,
          createdBy: opts.actorId ?? null,
        }),
      );

      const existing = await stockRepo.findOne({
        where: { warehouseId: item.warehouseId, productId: item.productId },
      });

      if (!existing) {
        await stockRepo.save(
          stockRepo.create({
            warehouseId: item.warehouseId,
            productId: item.productId,
            quantity,
            avgCost: unitCost,
          }),
        );
        continue;
      }

      const newQty = existing.quantity + quantity;
      // Weighted-average cost over the combined quantity.
      existing.avgCost =
        newQty > 0
          ? round2((existing.quantity * existing.avgCost + quantity * unitCost) / newQty)
          : unitCost;
      existing.quantity = newQty;
      await stockRepo.save(existing);
    }
  }

  /**
   * Reverse previously-applied opening stock inside the caller's transaction:
   * record an OUT/opening-reversal movement per line and decrement the running
   * balance using the ORIGINAL opening quantity & cost (the source of truth,
   * not the current product cost). Quantity may go negative when the caller has
   * force-confirmed — later transactions are never touched. Weighted-average
   * cost is preserved on the remaining quantity.
   */
  async applyReversal(
    items: OpeningStockItem[],
    manager: EntityManager,
    opts: ApplyOpeningOptions,
  ): Promise<void> {
    await this.assertNotFrozen(items, manager);
    const movementRepo = manager.getRepository(StockMovement);
    const stockRepo = manager.getRepository(WarehouseStock);

    for (const item of items) {
      const quantity = item.quantity || 0;
      const unitCost = item.unitCost || 0;

      await movementRepo.save(
        movementRepo.create({
          warehouseId: item.warehouseId,
          productId: item.productId,
          direction: StockDirection.OUT,
          movementType: StockMovementType.OPENING_REVERSAL,
          quantity,
          unitCost,
          movementDate: opts.movementDate,
          sourceType: 'opening_balance_reversal',
          sourceId: opts.sourceId,
          notes: item.notes ?? null,
          createdBy: opts.actorId ?? null,
        }),
      );

      const existing = await stockRepo.findOne({
        where: { warehouseId: item.warehouseId, productId: item.productId },
      });

      if (!existing) {
        // No balance row yet — reversal drives it negative (force path).
        await stockRepo.save(
          stockRepo.create({
            warehouseId: item.warehouseId,
            productId: item.productId,
            quantity: -quantity,
            avgCost: unitCost,
          }),
        );
        continue;
      }

      existing.quantity = round3(existing.quantity - quantity);
      // avgCost of the remaining on-hand quantity is unchanged by a removal.
      await stockRepo.save(existing);
    }
  }

  /**
   * Issue stock OUT of a warehouse (sales, purchase-returns, reversals of a
   * receive). Each balance row is locked (`pessimistic_write`) before it is read
   * and decremented, so two concurrent posts can never both pass the
   * availability check and oversell. Unless `allowNegative`, a shortfall throws
   * an Arabic error. Returns the weighted-average unit cost each line was issued
   * at — the caller uses this for COGS. Removing stock does not change avgCost.
   */
  async issue(
    items: StockLineInput[],
    manager: EntityManager,
    opts: IssueOptions,
  ): Promise<IssuedLine[]> {
    await this.assertNotFrozen(items, manager);
    const movementRepo = manager.getRepository(StockMovement);
    const stockRepo = manager.getRepository(WarehouseStock);
    const issued: IssuedLine[] = [];

    for (const item of items) {
      const quantity = item.quantity || 0;

      const existing = await stockRepo.findOne({
        where: { warehouseId: item.warehouseId, productId: item.productId },
        lock: { mode: 'pessimistic_write' },
      });

      const onHand = existing?.quantity ?? 0;
      const reserved = opts.respectReservations ? Math.max(0, existing?.reservedQuantity ?? 0) : 0;
      const available = onHand - reserved;
      // A warehouse configured «يسمح بالرصيد السالب» may go below zero physically,
      // but never takes goods reserved for customers (respectReservations).
      const warehouseAllowsNegative =
        !opts.allowNegative && !opts.respectReservations && available + 1e-6 < quantity
          ? await this.warehouseAllowsNegative(item.warehouseId, manager)
          : false;
      if (!opts.allowNegative && !warehouseAllowsNegative && available + 1e-6 < quantity) {
        throw new BadRequestException(
          reserved > 0
            ? `الكمية المتاحة من المنتج ${item.productName ?? ''} هي ${round3(Math.max(0, available))} فقط ` +
              `(الرصيد ${round3(onHand)} منها ${round3(reserved)} محجوزة لفواتير مبيعات لم تُسلَّم أو لأوامر تصنيع قيد التنفيذ)، ولا يمكن ترحيل كمية ${quantity}.`
            : `الكمية المتاحة من المنتج ${item.productName ?? ''} هي ${round3(onHand)} فقط، ولا يمكن ترحيل كمية ${quantity}.`,
        );
      }

      const exact = item.exactUnitCost !== undefined && item.exactUnitCost > 0 ? round2(item.exactUnitCost) : null;
      const unitCost = exact ?? round2(existing?.avgCost ?? item.unitCost ?? 0);

      await movementRepo.save(
        movementRepo.create({
          warehouseId: item.warehouseId,
          productId: item.productId,
          direction: StockDirection.OUT,
          movementType: opts.movementType,
          quantity,
          unitCost,
          movementDate: opts.movementDate,
          sourceType: opts.sourceType,
          sourceId: opts.sourceId,
          sourceNumber: opts.sourceNumber ?? null,
          createdBy: opts.actorId ?? null,
        }),
      );

      if (existing) {
        const left = round3(existing.quantity - quantity);
        if (exact !== null && left > 0 && existing.quantity > 0) {
          // value left = value before − what left at its own cost
          const valueLeft = existing.quantity * (Number(existing.avgCost) || 0) - quantity * exact;
          existing.avgCost = Math.max(0, Math.round((valueLeft / left) * 10000) / 10000);
        }
        existing.quantity = left;
        await stockRepo.save(existing);
      } else {
        await stockRepo.save(
          stockRepo.create({
            warehouseId: item.warehouseId,
            productId: item.productId,
            quantity: round3(-quantity),
            avgCost: unitCost,
          }),
        );
      }

      issued.push({
        warehouseId: item.warehouseId,
        productId: item.productId,
        quantity,
        unitCost,
        totalCost: round2(quantity * unitCost),
      });
    }

    return issued;
  }

  // =========================================================
  // «مصنّع لعملاء» — made-to-order balance (not for sale, not averaged)
  // =========================================================
  /**
   * Put manufactured units made for a customer into the warehouse's separate
   * made-to-order balance at their order cost (`unitCost`). The regular
   * `quantity` / `avgCost` are untouched.
   */
  async receiveMadeToOrder(items: StockLineInput[], manager: EntityManager, opts: ReceiveOptions): Promise<void> {
    await this.assertNotFrozen(items, manager);
    const movementRepo = manager.getRepository(StockMovement);
    const stockRepo = manager.getRepository(WarehouseStock);
    for (const item of items) {
      const quantity = round3(item.quantity || 0);
      if (quantity <= 0) continue;
      const unitCost = round2(item.unitCost ?? 0);
      await movementRepo.save(
        movementRepo.create({
          warehouseId: item.warehouseId,
          productId: item.productId,
          direction: StockDirection.IN,
          movementType: opts.movementType,
          quantity,
          unitCost,
          movementDate: opts.movementDate,
          sourceType: opts.sourceType,
          sourceId: opts.sourceId,
          sourceNumber: opts.sourceNumber ?? null,
          createdBy: opts.actorId ?? null,
          madeToOrder: true,
        }),
      );
      const existing = await stockRepo.findOne({ where: { warehouseId: item.warehouseId, productId: item.productId }, lock: { mode: 'pessimistic_write' } });
      if (!existing) {
        await stockRepo.save(stockRepo.create({ warehouseId: item.warehouseId, productId: item.productId, quantity: 0, avgCost: 0, mtoQuantity: quantity, mtoValue: round2(quantity * unitCost) }));
        continue;
      }
      existing.mtoQuantity = round3((Number(existing.mtoQuantity) || 0) + quantity);
      existing.mtoValue = round2((Number(existing.mtoValue) || 0) + quantity * unitCost);
      await stockRepo.save(existing);
    }
  }

  /**
   * Take made-to-order units out of the separate balance at THEIR order cost
   * (`exactUnitCost`) — delivery to the customer, reversal of production, or a
   * release to regular stock. Refuses more than is held.
   */
  async issueMadeToOrder(items: StockLineInput[], manager: EntityManager, opts: IssueOptions): Promise<IssuedLine[]> {
    await this.assertNotFrozen(items, manager);
    const movementRepo = manager.getRepository(StockMovement);
    const stockRepo = manager.getRepository(WarehouseStock);
    const issued: IssuedLine[] = [];
    for (const item of items) {
      const quantity = round3(item.quantity || 0);
      if (quantity <= 0) continue;
      const existing = await stockRepo.findOne({ where: { warehouseId: item.warehouseId, productId: item.productId }, lock: { mode: 'pessimistic_write' } });
      const held = Number(existing?.mtoQuantity) || 0;
      if (!existing || held + 1e-6 < quantity) {
        throw new BadRequestException(`الكمية المصنّعة للعميل من ${item.productName ?? 'المنتج'} في المخزن ${round3(held)} فقط، ولا يمكن صرف ${quantity}`);
      }
      const unitCost = round2(item.exactUnitCost ?? (held > 0 ? (Number(existing.mtoValue) || 0) / held : 0));
      await movementRepo.save(
        movementRepo.create({
          warehouseId: item.warehouseId,
          productId: item.productId,
          direction: StockDirection.OUT,
          movementType: opts.movementType,
          quantity,
          unitCost,
          movementDate: opts.movementDate,
          sourceType: opts.sourceType,
          sourceId: opts.sourceId,
          sourceNumber: opts.sourceNumber ?? null,
          createdBy: opts.actorId ?? null,
          madeToOrder: true,
        }),
      );
      existing.mtoQuantity = round3(held - quantity);
      // Nothing left → no value left (absorbs rounding).
      existing.mtoValue = existing.mtoQuantity > 0 ? Math.max(0, round2((Number(existing.mtoValue) || 0) - quantity * unitCost)) : 0;
      await stockRepo.save(existing);
      issued.push({ warehouseId: item.warehouseId, productId: item.productId, quantity, unitCost, totalCost: round2(quantity * unitCost) });
    }
    return issued;
  }

  /** Made-to-order units no longer owed to anyone → regular stock at their own cost (averaged in). */
  async releaseMadeToOrder(item: StockLineInput & { exactUnitCost: number }, manager: EntityManager, opts: IssueOptions): Promise<void> {
    await this.issueMadeToOrder([item], manager, opts);
    await this.receive([{ ...item, unitCost: item.exactUnitCost }], manager, opts);
  }

  /** Regular stock back into the made-to-order balance (a closed quantity is owed again). */
  async holdMadeToOrder(item: StockLineInput & { exactUnitCost: number }, manager: EntityManager, opts: IssueOptions): Promise<void> {
    await this.issue([item], manager, { ...opts, respectReservations: true });
    await this.receiveMadeToOrder([{ ...item, unitCost: item.exactUnitCost }], manager, opts);
  }

  /** Warehouse policy flag «يسمح بالرصيد السالب». */
  /**
   * D1 of the stock audit: a sheet that is being counted with «تجميد المخزن» on
   * blocks every stock movement of its warehouse until it is submitted.
   */
  private async assertNotFrozen(items: { warehouseId: string }[], manager: EntityManager): Promise<void> {
    const ids = [...new Set(items.map((i) => i.warehouseId).filter(Boolean))];
    if (!ids.length) return;
    const rows: { sheet_number: string; name: string }[] = await manager.query(
      `SELECT s.sheet_number, w.name FROM stock_audit_sheets s JOIN warehouses w ON w.id = s.warehouse_id
        WHERE s.warehouse_id IN (${ids.map(() => '?').join(',')}) AND s.status = 'counting' AND s.freeze_stock = 1 AND s.deleted_at IS NULL LIMIT 1`,
      ids,
    );
    if (rows.length) {
      throw new BadRequestException(`المخزن «${rows[0].name}» مجمّد أثناء الجرد (${rows[0].sheet_number}) — لا يمكن تحريك مخزونه حتى تسليم ورقة الجرد`);
    }
  }

  private async warehouseAllowsNegative(warehouseId: string, manager: EntityManager): Promise<boolean> {
    const wh = await manager.getRepository(Warehouse).findOne({
      where: { id: warehouseId },
      select: { id: true, allowNegativeStock: true },
      withDeleted: true,
    });
    return !!wh?.allowNegativeStock;
  }

  /**
   * Soft-reserve stock for posted-but-undelivered sales lines. Increases
   * `reservedQuantity` only — never `quantity`, never a movement row. Over-
   * reservation is allowed (matching the "sell then procure" flow; availability
   * is surfaced to the user before posting). Upserts the balance row if absent.
   */
  async reserve(items: StockLineInput[], manager: EntityManager): Promise<void> {
    const stockRepo = manager.getRepository(WarehouseStock);
    for (const item of items) {
      const quantity = item.quantity || 0;
      if (quantity <= 0) continue;
      const existing = await stockRepo.findOne({
        where: { warehouseId: item.warehouseId, productId: item.productId },
        lock: { mode: 'pessimistic_write' },
      });
      if (existing) {
        existing.reservedQuantity = round3(existing.reservedQuantity + quantity);
        await stockRepo.save(existing);
      } else {
        await stockRepo.save(
          stockRepo.create({
            warehouseId: item.warehouseId,
            productId: item.productId,
            quantity: 0,
            reservedQuantity: round3(quantity),
            avgCost: 0,
          }),
        );
      }
    }
  }

  /**
   * Release a previously-held reservation — on delivery (goods actually issued)
   * or when a reserving invoice is reversed. Decreases `reservedQuantity`,
   * floored at zero. The row is locked before update.
   */
  async releaseReservation(items: StockLineInput[], manager: EntityManager): Promise<void> {
    const stockRepo = manager.getRepository(WarehouseStock);
    for (const item of items) {
      const quantity = item.quantity || 0;
      if (quantity <= 0) continue;
      const existing = await stockRepo.findOne({
        where: { warehouseId: item.warehouseId, productId: item.productId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!existing) continue;
      existing.reservedQuantity = round3(Math.max(0, existing.reservedQuantity - quantity));
      await stockRepo.save(existing);
    }
  }

  /**
   * Receive stock INTO a warehouse (purchases, sale-returns, reversal of a
   * sale). Records an IN movement at the supplied `unitCost` and folds it into
   * the running weighted-average balance. The row is locked before update.
   */
  async receive(
    items: StockLineInput[],
    manager: EntityManager,
    opts: ReceiveOptions,
  ): Promise<void> {
    await this.assertNotFrozen(items, manager);
    const movementRepo = manager.getRepository(StockMovement);
    const stockRepo = manager.getRepository(WarehouseStock);

    for (const item of items) {
      const quantity = item.quantity || 0;
      const unitCost = round2(item.unitCost ?? 0);

      await movementRepo.save(
        movementRepo.create({
          warehouseId: item.warehouseId,
          productId: item.productId,
          direction: StockDirection.IN,
          movementType: opts.movementType,
          quantity,
          unitCost,
          movementDate: opts.movementDate,
          sourceType: opts.sourceType,
          sourceId: opts.sourceId,
          sourceNumber: opts.sourceNumber ?? null,
          createdBy: opts.actorId ?? null,
        }),
      );

      const existing = await stockRepo.findOne({
        where: { warehouseId: item.warehouseId, productId: item.productId },
        lock: { mode: 'pessimistic_write' },
      });

      if (!existing) {
        await stockRepo.save(
          stockRepo.create({
            warehouseId: item.warehouseId,
            productId: item.productId,
            quantity,
            avgCost: unitCost,
          }),
        );
        continue;
      }

      const newQty = round3(existing.quantity + quantity);
      existing.avgCost =
        newQty > 0
          ? round2(
              (existing.quantity * existing.avgCost + quantity * unitCost) / newQty,
            )
          : unitCost;
      existing.quantity = newQty;
      await stockRepo.save(existing);
    }
  }

  /** Paginated on-hand balances, optionally filtered by warehouse and category (incl. subcategories). */
  async findAll(
    query: PaginationQueryDto & { categoryId?: string; productId?: string },
    warehouseId?: string,
    branchScope: BranchScope = null,
  ): Promise<PaginatedResult<WarehouseStock>> {
    const categoryIds = await this.categorySubtree(query.categoryId);
    const qb = this.stockRepository
      .createQueryBuilder('stock')
      .leftJoinAndSelect('stock.product', 'product')
      .leftJoinAndSelect('product.unit', 'unit')
      .leftJoinAndSelect('stock.warehouse', 'warehouse');

    this.applyBalanceFilters(qb, { search: query.search, warehouseId, productId: query.productId, categoryIds }, branchScope);

    qb.orderBy('product.code', query.order);
    qb.skip(query.skip).take(query.perPage);

    const [items, total] = await qb.getManyAndCount();
    return paginate(items, total, query.page, query.perPage);
  }

  /**
   * The balances list's filters, shared by the page query and the summary cards.
   * Expects the `product` and `warehouse` aliases to be joined on `stock`.
   */
  private applyBalanceFilters(
    qb: ReturnType<Repository<WarehouseStock>['createQueryBuilder']>,
    query: { search?: string; warehouseId?: string; productId?: string; categoryIds?: string[] | null },
    branchScope: BranchScope,
  ): void {
    // Branch-restricted users only see stock in their own branch's warehouses.
    applyBranchScope(qb, 'warehouse.branchId', branchScope);
    if (query.warehouseId) {
      qb.andWhere('stock.warehouseId = :warehouseId', { warehouseId: query.warehouseId });
    }
    if (query.productId) qb.andWhere('stock.productId = :productId', { productId: query.productId });
    if (query.search) {
      qb.andWhere('(product.code LIKE :s OR product.name LIKE :s)', {
        s: `%${query.search}%`,
      });
    }
    if (query.categoryIds) {
      qb.andWhere('product.categoryId IN (:...categoryIds)', { categoryIds: query.categoryIds });
    }
  }

  /** Category + all its subcategories (null when none selected). */
  private categorySubtree(categoryId?: string | null): Promise<string[] | null> {
    return categorySubtreeIds(this.stockRepository.manager, categoryId);
  }

  /**
   * Analysis cards for the balances list, over EXACTLY the list's filters. One
   * balance row = one product in one warehouse; the reorder check compares each
   * row's on-hand quantity with the product's reorder point (when one is set).
   */
  async balancesSummary(query: StockQueryDto, branchScope: BranchScope = null) {
    const qb = this.stockRepository
      .createQueryBuilder('stock')
      .leftJoin('stock.product', 'product')
      .leftJoin('stock.warehouse', 'warehouse');
    const categoryIds = await this.categorySubtree(query.categoryId);
    this.applyBalanceFilters(qb, { search: query.search, warehouseId: query.warehouseId, productId: query.productId, categoryIds }, branchScope);
    const raw = await qb
      .select('COUNT(*)', 'cnt')
      .addSelect('COUNT(DISTINCT stock.productId)', 'products')
      .addSelect('COALESCE(SUM(stock.quantity), 0)', 'qty')
      .addSelect('COALESCE(SUM(stock.reservedQuantity), 0)', 'reserved')
      .addSelect('COALESCE(SUM(stock.quantity * stock.avgCost), 0)', 'value')
      .addSelect('COALESCE(SUM(stock.mtoQuantity), 0)', 'mtoQty')
      .addSelect('COALESCE(SUM(stock.mtoValue), 0)', 'mtoValue')
      .addSelect(
        `SUM(CASE WHEN product.reorderPoint > 0 AND stock.quantity > 0 AND stock.quantity <= product.reorderPoint THEN 1 ELSE 0 END)`,
        'belowReorder',
      )
      .addSelect(`SUM(CASE WHEN stock.quantity <= 0 THEN 1 ELSE 0 END)`, 'nonPositive')
      .addSelect(`SUM(CASE WHEN stock.quantity < 0 THEN 1 ELSE 0 END)`, 'negative')
      .getRawOne<Record<string, string | null>>();
    const n = (k: string) => Number(raw?.[k] ?? 0) || 0;
    return {
      count: n('cnt'),
      productsCount: n('products'),
      totalQuantity: round3(n('qty')),
      reservedQuantity: round3(n('reserved')),
      // Regular stock + «مصنّع لعملاء» (held at their own order cost) = the inventory ledger.
      stockValue: round2(n('value') + n('mtoValue')),
      madeToOrderQuantity: round3(n('mtoQty')),
      madeToOrderValue: round2(n('mtoValue')),
      belowReorderCount: n('belowReorder'),
      nonPositiveCount: n('nonPositive'),
      negativeCount: n('negative'),
    };
  }

  /** Products present in one warehouse with their on-hand quantity + weighted-avg
   *  cost. Powers the manufacturing BOM editor: pick the warehouse first, then the
   *  component from what's actually available there. */
  async costs(
    warehouseId: string,
    branchScope: BranchScope = null,
    productType?: string,
  ): Promise<
    {
      productId: string; productCode: string | null; productName: string | null; unitName: string | null;
      /** Searchable in product pickers (barcode scanner). */
      barcode: string | null;
      avgCost: number; quantity: number;
      /** Reserved for posted, undelivered sales invoices. */
      reservedQuantity: number;
      /** quantity − reservedQuantity: what can leave the warehouse now. */
      available: number;
    }[]
  > {
    const qb = this.stockRepository
      .createQueryBuilder('stock')
      .leftJoin('stock.warehouse', 'warehouse')
      .leftJoin('stock.product', 'product')
      .leftJoin('product.unit', 'unit')
      .select('stock.productId', 'productId')
      .addSelect('product.code', 'productCode')
      .addSelect('product.name', 'productName')
      .addSelect('product.barcode', 'barcode')
      .addSelect('unit.name', 'unitName')
      .addSelect('stock.avgCost', 'avgCost')
      .addSelect('stock.quantity', 'quantity')
      .addSelect('stock.reservedQuantity', 'reserved')
      .where('stock.warehouseId = :warehouseId', { warehouseId })
      .orderBy('product.name', 'ASC');
    if (productType) qb.andWhere('product.productType = :productType', { productType });
    applyBranchScope(qb, 'warehouse.branchId', branchScope);
    const rows = await qb.getRawMany<{
      productId: string;
      productCode: string | null;
      productName: string | null;
      barcode: string | null;
      unitName: string | null;
      avgCost: string;
      quantity: string;
      reserved: string | null;
    }>();
    return rows.map((r) => ({
      productId: r.productId,
      productCode: r.productCode ?? null,
      productName: r.productName ?? null,
      barcode: r.barcode ?? null,
      unitName: r.unitName ?? null,
      avgCost: Number(r.avgCost ?? 0),
      quantity: Number(r.quantity ?? 0),
      reservedQuantity: Number(r.reserved ?? 0),
      available: round3(Number(r.quantity ?? 0) - Number(r.reserved ?? 0)),
    }));
  }
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function round3(value: number): number {
  return Math.round((value + Number.EPSILON) * 1000) / 1000;
}
