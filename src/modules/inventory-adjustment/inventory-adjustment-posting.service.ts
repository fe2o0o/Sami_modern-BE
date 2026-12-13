import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DataSource, EntityManager, In } from 'typeorm';
import { isWithinBranchScope } from "../../common/utils/branch-scope.util";
import { InventoryAdjustment } from './entities/inventory-adjustment.entity';
import {
  AdjustmentType,
  InventoryAdjustmentStatus,
} from './enums/inventory-adjustment.enum';
import { ReverseInventoryAdjustmentDto } from './dto/reverse-inventory-adjustment.dto';
import { Product } from '../product/entities/product.entity';
import { applyEffectiveAccounts } from '../product/product-accounts';
import { ProductType } from '../product/enums/product-type.enum';
import { AccountingSetting } from '../accounting-setting/entities/accounting-setting.entity';
import { FiscalYear } from '../fiscal-year/entities/fiscal-year.entity';
import { AccountingPeriod } from '../accounting-period/entities/accounting-period.entity';
import { StockLineInput, StockService } from '../stock/stock.service';
import { StockMovementType } from '../stock/enums/stock.enum';
import { WarehouseStock } from '../stock/entities/warehouse-stock.entity';
import { SequenceService } from '../sequence/sequence.service';
import {
  JournalEntryService,
  JournalLineInput,
} from '../journal-entry/journal-entry.service';
import { JournalSourceType } from '../journal-entry/enums/journal-entry.enum';
import { JournalLineBuilder } from '../journal-entry/journal-line-builder';

/** `inventory_adjustments.source_type` of adjustments created by an approved stock-audit sheet. */
export const STOCK_AUDIT_SOURCE = 'stock_audit';

/** Optional accounts for the variance side of the journal (fall back to the adjustment account). */
export interface AdjustmentAccounts {
  shortageAccountId?: string | null;
  surplusAccountId?: string | null;
}

function round3(v: number): number {
  return Math.round((v + Number.EPSILON) * 1000) / 1000;
}

function round2(v: number): number {
  return Math.round((v + Number.EPSILON) * 100) / 100;
}

/**
 * Stock + accounting side-effects of an inventory adjustment. On posting, in one
 * transaction: each INCREASE line receives stock at its entered cost, each
 * DECREASE line issues stock at its current weighted-average cost, and one
 * balanced journal posts against the inventory-adjustment account.
 */
@Injectable()
export class InventoryAdjustmentPostingService {
  constructor(
    private readonly stockService: StockService,
    private readonly sequenceService: SequenceService,
    private readonly journalService: JournalEntryService,
    private readonly dataSource: DataSource,
  ) {}

  async post(id: string, actorId?: string, branchScope: string[] | null = null): Promise<InventoryAdjustment> {
    return this.dataSource.transaction((manager) => this.postWithin(id, manager, actorId, branchScope));
  }

  /**
   * Posts a DRAFT adjustment inside the caller's transaction. The stock audit
   * uses it to create + post a sheet's adjustment in the approval transaction,
   * optionally with its own shortage / surplus accounts (else the adjustment account).
   */
  async postWithin(
    id: string,
    manager: EntityManager,
    actorId?: string,
    branchScope: string[] | null = null,
    accounts: AdjustmentAccounts = {},
  ): Promise<InventoryAdjustment> {
    const adjustment = await this.lock(manager, id);
    if (!isWithinBranchScope(adjustment.branchId, branchScope)) {
      throw new NotFoundException('لم يتم العثور على تسوية المخزون');
    }
    if (adjustment.status !== InventoryAdjustmentStatus.DRAFT) {
      throw new BadRequestException('لا يمكن ترحيل تسوية غير مسودة');
    }
    if (!adjustment.items?.length) throw new BadRequestException('لا يمكن ترحيل تسوية بدون أصناف');

    const { fiscalYear } = await this.assertOpenPostingContext(
      adjustment.fiscalYearId, adjustment.accountingPeriodId, adjustment.adjustmentDate, manager,
    );
    const settings = await manager.getRepository(AccountingSetting).findOne({ where: {} });
    if (!settings) throw new BadRequestException('يجب ضبط إعدادات المحاسبة أولاً');
    if (!settings.inventoryAdjustmentAccountId) {
      throw new BadRequestException('حساب تسويات المخزون غير محدد في إعدادات المحاسبة');
    }

    const products = await this.loadProducts(adjustment.items.map((i) => i.productId), manager);
    for (const item of adjustment.items) {
      const product = products.get(item.productId);
      if (!product) throw new BadRequestException('أحد المنتجات غير موجود');
      if (!this.resolveInventoryAccount(product, settings)) {
        throw new BadRequestException(`حساب المخزون للمنتج "${product.name}" غير محدد`);
      }
    }

    const number = await this.sequenceService.nextDocumentNumber('ADJ', fiscalYear, manager);

    // A shortage can only take out what the warehouse actually holds.
    await this.assertOnHand(
      adjustment.warehouseId,
      adjustment.items.filter((i) => i.adjustmentType === AdjustmentType.DECREASE),
      manager,
      'لا يمكن ترحيل التسوية بالنقص لأن الكمية أكبر من الرصيد',
    );

    // Apply stock per line, capturing DECREASE cost from the live average.
    for (const item of adjustment.items) {
      const line: StockLineInput = {
        warehouseId: adjustment.warehouseId,
        productId: item.productId,
        productName: item.productName ?? undefined,
        quantity: item.quantity,
        unitCost: item.unitCost,
      };
      if (item.adjustmentType === AdjustmentType.INCREASE) {
        await this.stockService.receive([line], manager, this.opts(number, adjustment, actorId));
      } else {
        const issued = await this.stockService.issue([line], manager, {
          ...this.opts(number, adjustment, actorId),
          allowNegative: true,
        });
        item.unitCost = issued[0].unitCost;
        item.lineValue = issued[0].totalCost;
      }
    }

    const totalValue = round2(
      adjustment.items.reduce(
        (s, i) => s + (i.adjustmentType === AdjustmentType.INCREASE ? i.lineValue : -i.lineValue),
        0,
      ),
    );

    const lines = this.buildJournalLines(adjustment, products, settings, number, accounts);
    const journalEntry = await this.journalService.createSystemJournalEntry(
      {
        sourceType: JournalSourceType.INVENTORY_ADJUSTMENT,
        sourceId: adjustment.id,
        sourceNumber: number,
        entryDate: adjustment.adjustmentDate,
        fiscalYearId: adjustment.fiscalYearId,
        accountingPeriodId: adjustment.accountingPeriodId,
        branchId: adjustment.branchId,
        description: `تسوية مخزون ${number}${adjustment.notes ? ` — ${adjustment.notes}` : ''}`,
        lines,
        actorId,
      },
      manager,
    );

    adjustment.adjustmentNumber = number;
    adjustment.status = InventoryAdjustmentStatus.POSTED;
    adjustment.totalValue = totalValue;
    adjustment.journalEntryId = journalEntry.id;
    adjustment.postedAt = new Date();
    adjustment.postedBy = actorId ?? null;
    adjustment.updatedBy = actorId ?? null;

    await manager.getRepository(InventoryAdjustment).save(adjustment);
    return this.reload(manager, id);
  }

  async reverse(id: string, dto: ReverseInventoryAdjustmentDto, actorId?: string, branchScope: string[] | null = null): Promise<InventoryAdjustment> {
    return this.dataSource.transaction(async (manager) => {
      const adjustment = await this.lock(manager, id);
      if (adjustment.sourceType === STOCK_AUDIT_SOURCE) {
        throw new BadRequestException(`هذه التسوية ناتجة عن الجرد ${adjustment.sourceNumber ?? ''} — اعكسها من ورقة الجرد`);
      }
      return this.reverseWithin(id, dto, manager, actorId, branchScope);
    });
  }

  /** Reverses a POSTED adjustment inside the caller's transaction (used by the stock audit). */
  async reverseWithin(
    id: string,
    dto: ReverseInventoryAdjustmentDto,
    manager: EntityManager,
    actorId?: string,
    branchScope: string[] | null = null,
  ): Promise<InventoryAdjustment> {
    const adjustment = await this.lock(manager, id);
    if (!isWithinBranchScope(adjustment.branchId, branchScope)) {
      throw new NotFoundException('لم يتم العثور على تسوية المخزون');
    }
    if (adjustment.status === InventoryAdjustmentStatus.REVERSED) {
      throw new ConflictException('التسوية معكوسة بالفعل');
    }
    if (adjustment.status !== InventoryAdjustmentStatus.POSTED) {
      throw new BadRequestException('لا يمكن عكس تسوية غير مُرحّلة');
    }
    const period = await this.getOpenPeriod(dto.accountingPeriodId, manager);
    this.assertDateWithin(dto.reversalDate, period.startDate, period.endDate,
      'تاريخ العكس خارج نطاق الفترة المحاسبية المختارة');

    const original = adjustment.journalEntryId
      ? await this.journalService.findWithLines(adjustment.journalEntryId)
      : null;
    if (!original) throw new BadRequestException('تعذّر إيجاد القيد الأصلي للتسوية');

    // Undoing a surplus takes its goods back out — only while they are still there.
    await this.assertOnHand(
      adjustment.warehouseId,
      adjustment.items.filter((i) => i.adjustmentType === AdjustmentType.INCREASE),
      manager,
      'لا يمكن عكس التسوية بالزيادة لأن جزءاً من كميتها لم يعد في المخزن',
    );

    // Reverse stock: undo each line at its original cost.
    for (const item of adjustment.items) {
      const line: StockLineInput = {
        warehouseId: adjustment.warehouseId,
        productId: item.productId,
        productName: item.productName ?? undefined,
        quantity: item.quantity,
        unitCost: item.unitCost,
      };
      if (item.adjustmentType === AdjustmentType.INCREASE) {
        // The surplus leaves at the cost it came in at — the same value the
        // reversal entry credits — not today's average (which would leave the
        // warehouse value and the inventory account apart). Availability was
        // checked above, so no negative balance is allowed here.
        await this.stockService.issue([{ ...line, exactUnitCost: item.unitCost }], manager,
          this.opts(adjustment.adjustmentNumber, adjustment, actorId, dto.reversalDate));
      } else {
        await this.stockService.receive([line], manager,
          this.opts(adjustment.adjustmentNumber, adjustment, actorId, dto.reversalDate));
      }
    }

    const reversalLines: JournalLineInput[] = original.lines.map((l) => ({
      accountId: l.accountId,
      debit: l.credit,
      credit: l.debit,
      description: l.description ? `عكس: ${l.description}` : 'عكس تسوية مخزون',
    }));
    const reversalEntry = await this.journalService.createSystemJournalEntry(
      {
        sourceType: JournalSourceType.INVENTORY_ADJUSTMENT,
        sourceId: adjustment.id,
        sourceNumber: adjustment.adjustmentNumber,
        entryDate: dto.reversalDate,
        fiscalYearId: period.fiscalYearId,
        accountingPeriodId: period.id,
        branchId: adjustment.branchId,
        description: `عكس تسوية مخزون ${adjustment.adjustmentNumber ?? ''} — ${dto.reason}`,
        reversalOfJournalEntryId: original.id,
        lines: reversalLines,
        actorId,
      },
      manager,
    );
    await this.journalService.markEntryReversed(original.id, reversalEntry.id, dto.reason, actorId, manager);

    adjustment.status = InventoryAdjustmentStatus.REVERSED;
    adjustment.reversedAt = new Date();
    adjustment.reversedBy = actorId ?? null;
    adjustment.reversalReason = dto.reason;
    adjustment.reversalJournalEntryId = reversalEntry.id;
    adjustment.updatedBy = actorId ?? null;

    await manager.getRepository(InventoryAdjustment).save(adjustment);
    return this.reload(manager, id);
  }

  // =========================================================
  // ACCOUNTING
  // =========================================================
  private buildJournalLines(
    adjustment: InventoryAdjustment,
    products: Map<string, Product>,
    settings: AccountingSetting,
    number: string,
    accounts: AdjustmentAccounts = {},
  ): JournalLineInput[] {
    const b = new JournalLineBuilder();
    const ref = `تسوية مخزون ${number}`;
    const adjAccount = settings.inventoryAdjustmentAccountId!;
    const dims = { warehouseId: adjustment.warehouseId };
    for (const item of adjustment.items) {
      const inv = this.resolveInventoryAccount(products.get(item.productId)!, settings)!;
      if (item.adjustmentType === AdjustmentType.INCREASE) {
        b.add(inv, item.lineValue, 0, `زيادة مخزون — ${ref}`, dims);
        b.add(accounts.surplusAccountId || adjAccount, 0, item.lineValue, `فروق زيادة مخزون — ${ref}`, dims);
      } else {
        b.add(accounts.shortageAccountId || adjAccount, item.lineValue, 0, `فروق عجز مخزون — ${ref}`, dims);
        b.add(inv, 0, item.lineValue, `عجز مخزون — ${ref}`, dims);
      }
    }
    return b.build();
  }

  private resolveInventoryAccount(product: Product, settings: AccountingSetting): string | null {
    if (product.inventoryAccountId) return product.inventoryAccountId;
    return product.productType === ProductType.RAW_MATERIAL
      ? settings.rawMaterialInventoryAccountId
      : settings.finishedGoodsInventoryAccountId;
  }

  // =========================================================
  // HELPERS
  // =========================================================
  private opts(
    number: string | null,
    adjustment: InventoryAdjustment,
    actorId?: string,
    date?: string,
  ) {
    return {
      movementType: StockMovementType.ADJUSTMENT,
      sourceType: JournalSourceType.INVENTORY_ADJUSTMENT,
      sourceId: adjustment.id,
      sourceNumber: number,
      movementDate: date ?? adjustment.adjustmentDate,
      actorId,
    };
  }

  /** Refuse when the lines (summed per product) take out more than the warehouse holds. */
  private async assertOnHand(
    warehouseId: string,
    items: { productId: string; productName?: string | null; quantity: number }[],
    manager: EntityManager,
    message: string,
  ): Promise<void> {
    const wanted = new Map<string, { qty: number; name: string }>();
    for (const i of items) {
      const w = wanted.get(i.productId) ?? { qty: 0, name: i.productName ?? '' };
      w.qty = round3(w.qty + (Number(i.quantity) || 0));
      wanted.set(i.productId, w);
    }
    const short: string[] = [];
    for (const [productId, w] of wanted) {
      const s = await manager.getRepository(WarehouseStock).findOne({
        where: { warehouseId, productId },
        lock: { mode: 'pessimistic_write' },
      });
      const onHand = Number(s?.quantity) || 0;
      if (onHand + 1e-6 < w.qty) short.push(`«${w.name}»: الرصيد ${round3(Math.max(0, onHand))} والمطلوب ${w.qty}`);
    }
    if (short.length) throw new BadRequestException(`${message} — ${short.join(' · ')}`);
  }

  private async lock(manager: EntityManager, id: string): Promise<InventoryAdjustment> {
    const a = await manager.findOne(InventoryAdjustment, {
      where: { id },
      relations: { items: true },
      order: { items: { lineNumber: 'ASC' } },
      lock: { mode: 'pessimistic_write' },
    });
    if (!a) throw new NotFoundException('لم يتم العثور على تسوية المخزون');
    return a;
  }

  private reload(manager: EntityManager, id: string): Promise<InventoryAdjustment> {
    return manager.findOne(InventoryAdjustment, {
      where: { id },
      relations: { items: true },
      order: { items: { lineNumber: 'ASC' } },
    }) as Promise<InventoryAdjustment>;
  }

  private async loadProducts(ids: string[], manager: EntityManager): Promise<Map<string, Product>> {
    const unique = [...new Set(ids)];
    const rows = unique.length
      ? await manager.getRepository(Product).find({ where: { id: In(unique) } })
      : [];
    // Category-level accounts take precedence over the product's own (legacy) ones.
    await applyEffectiveAccounts(rows, manager);
    return new Map(rows.map((p): [string, Product] => [p.id, p]));
  }

  private async assertOpenPostingContext(
    fiscalYearId: string,
    accountingPeriodId: string,
    entryDate: string,
    manager: EntityManager,
  ): Promise<{ fiscalYear: FiscalYear; period: AccountingPeriod }> {
    const fiscalYear = await manager.getRepository(FiscalYear).findOne({ where: { id: fiscalYearId } });
    if (!fiscalYear) throw new NotFoundException('السنة المالية غير موجودة');
    if (fiscalYear.isClosed) throw new BadRequestException('السنة المالية مغلقة');
    const period = await manager.getRepository(AccountingPeriod).findOne({ where: { id: accountingPeriodId } });
    if (!period) throw new NotFoundException('الفترة المحاسبية غير موجودة');
    if (period.fiscalYearId !== fiscalYear.id) {
      throw new BadRequestException('الفترة المحاسبية لا تتبع السنة المالية المختارة');
    }
    if (period.isClosed) throw new BadRequestException('لا يمكن الترحيل إلى فترة محاسبية مغلقة');
    this.assertDateWithin(entryDate, period.startDate, period.endDate, 'تاريخ التسوية خارج نطاق الفترة المحاسبية');
    return { fiscalYear, period };
  }

  private async getOpenPeriod(id: string, manager: EntityManager): Promise<AccountingPeriod> {
    const period = await manager.getRepository(AccountingPeriod).findOne({ where: { id } });
    if (!period) throw new NotFoundException('الفترة المحاسبية للعكس غير موجودة');
    if (period.isClosed) throw new BadRequestException('الفترة المحاسبية للعكس مغلقة، يرجى اختيار فترة مفتوحة');
    return period;
  }

  private assertDateWithin(date: string, start: string, end: string, message: string): void {
    const d = new Date(date).getTime();
    if (d < new Date(start).getTime() || d > new Date(end).getTime()) {
      throw new BadRequestException(message);
    }
  }
}
