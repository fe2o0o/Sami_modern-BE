import { ManufacturingStageService } from './manufacturing-stage.service';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource, EntityManager, In } from 'typeorm';
import { isWithinBranchScope } from '../../common/utils/branch-scope.util';
import { ManufacturingOrder } from './entities/manufacturing-order.entity';
import { ManufacturingOrderComponent } from './entities/manufacturing-order-component.entity';
import { ManufacturingOrderStatus } from './enums/manufacturing.enum';
import { ProduceManufacturingOrderDto } from './dto/produce-manufacturing-order.dto';
import { Product } from '../product/entities/product.entity';
import { ProductType } from '../product/enums/product-type.enum';
import { applyEffectiveAccounts } from '../product/product-accounts';
import { Supplier } from '../supplier/entities/supplier.entity';
import { AccountingSetting } from '../accounting-setting/entities/accounting-setting.entity';
import { FiscalYear } from '../fiscal-year/entities/fiscal-year.entity';
import { AccountingPeriod } from '../accounting-period/entities/accounting-period.entity';
import { SalesDeliveryItem } from '../sales-delivery/entities/sales-delivery-item.entity';
import { SalesLineType } from '../sales-invoice/enums/sales-invoice.enum';
import { StockLineInput, StockService } from '../stock/stock.service';
import { WarehouseStock } from '../stock/entities/warehouse-stock.entity';
import { Warehouse } from '../warehouse/entities/warehouse.entity';
import { StockMovementType } from '../stock/enums/stock.enum';
import { JournalEntryService, JournalLineInput } from '../journal-entry/journal-entry.service';
import { JournalSourceType } from '../journal-entry/enums/journal-entry.enum';
import { SupplierLedgerService } from '../supplier/supplier-ledger.service';
import { SupplierTransactionType } from '../supplier/enums/supplier-transaction.enum';
import { missingAccountMessage } from '../product/product-accounts';
import { JournalEntry } from '../journal-entry/entities/journal-entry.entity';
import { JournalEntryStatus } from '../journal-entry/enums/journal-entry.enum';
import { SalesInvoiceItem } from '../sales-invoice/entities/sales-invoice-item.entity';
import { SalesInvoice } from '../sales-invoice/entities/sales-invoice.entity';
import { SalesInvoiceStatus } from '../sales-invoice/enums/sales-invoice.enum';
import { unitCostsOf } from '../sales-invoice/product-unit-cost.util';
import { businessToday } from '../../common/utils/business-date.util';
import { directMaterialCostOf, directMaterialLinesOf } from './direct-material.util';
import { PurchaseInvoiceItem } from '../purchase-invoice/entities/purchase-invoice-item.entity';

function round2(v: number): number { return Math.round((v + Number.EPSILON) * 100) / 100; }
function round3(v: number): number { return Math.round((v + Number.EPSILON) * 1000) / 1000; }
/** «Today» in Egypt (the server may run on UTC). */
function todayIso(): string {
  return businessToday();
}

/**
 * Manufacturing order lifecycle with its accounting:
 *
 *  START (NEW → IN_PROGRESS) — the factory's fee is booked to the supplier
 *    right away: DR manufacturing-fee (clearing) / CR supplier control, plus a
 *    supplier subledger credit whose description names the customer and the
 *    sales invoice. Requires a supplier and a fee.
 *
 *  PRODUCE — issue the BOM components at weighted-average cost, receive the
 *    finished product at (components + fee). Journal: DR finished goods /
 *    CR raw materials / CR the fee. When the fee was booked at start, the fee
 *    credit clears the manufacturing-fee account (net zero) and NO second
 *    payable is recorded; legacy/in-house orders keep booking the fee here.
 *
 *  CANCEL — an order whose fee was booked gets a reversing entry and a
 *    supplier subledger debit before it is cancelled.
 */
@Injectable()
export class ManufacturingProductionService {
  constructor(
    private readonly stockService: StockService,
    private readonly journalService: JournalEntryService,
    private readonly supplierLedger: SupplierLedgerService,
    private readonly dataSource: DataSource,
    private readonly stages: ManufacturingStageService,
  ) {}

  /** Subledger/journal narration: order · product · customer · invoice. */
  private feeDescription(order: ManufacturingOrder): string {
    return `رسوم تصنيع أمر ${order.orderNumber ?? ''} — ${order.productName ?? ''} — العميل: ${order.customerName ?? '—'} — فاتورة: ${order.sourceNumber ?? '—'}`;
  }

  // =========================================================
  // START EXECUTION — books the fee to the factory (supplier)
  // =========================================================
  async start(orderId: string, actorId?: string, branchScope: string[] | null = null): Promise<ManufacturingOrder> {
    return this.dataSource.transaction(async (manager) => {
      const order = await manager.findOne(ManufacturingOrder, { where: { id: orderId }, lock: { mode: 'pessimistic_write' } });
      if (!order || !isWithinBranchScope(order.branchId, branchScope)) throw new NotFoundException('لم يتم العثور على أمر التصنيع');
      if (order.status !== ManufacturingOrderStatus.NEW) throw new BadRequestException('يمكن بدء التنفيذ لأمر جديد فقط');
      // Only a factory order carries a fee (what the factory is owed); in-house
      // orders cost components + workers' wages (booked per stage) — no fee.
      if (!order.factorySupplierId) order.manufacturingFee = 0;
      const fee = round2(order.manufacturingFee ?? 0);
      if (order.factorySupplierId && fee <= 0) {
        throw new BadRequestException('حدد رسوم التصنيع قبل بدء التنفيذ — تُرحَّل على المورّد عند البدء');
      }

      let supplier: Supplier | null = null;
      if (order.factorySupplierId) {
        supplier = await manager.getRepository(Supplier).findOne({ where: { id: order.factorySupplierId } });
        if (!supplier) throw new BadRequestException('المصنع (المورّد) غير موجود');
      }

      let journalId: string | null = null;
      if (fee > 0) {
        const settings = await manager.getRepository(AccountingSetting).findOne({ where: {} });
        if (!settings) throw new BadRequestException('يجب ضبط إعدادات المحاسبة أولاً');
        const product = await manager.getRepository(Product).findOne({ where: { id: order.productId } });
        if (!product) throw new BadRequestException('المنتج المُصنّع غير موجود');
        await applyEffectiveAccounts([product], manager);
        // The fee is part of the product's cost, so it goes straight into the
        // product's inventory (cost) account — not a separate expense.
        const productCostAcc = product.inventoryAccountId ?? settings.finishedGoodsInventoryAccountId;
        if (!productCostAcc) throw new BadRequestException(missingAccountMessage('inventory', product.name));
        const creditAcc = supplier ? settings.supplierControlAccountId : settings.manufacturingFeeAccountId;
        if (!creditAcc) {
          throw new BadRequestException(
            supplier ? 'حساب مراقبة الموردين غير محدد في إعدادات المحاسبة' : 'حساب رسوم التصنيع (داخلي) غير محدد في إعدادات المحاسبة',
          );
        }

        const date = todayIso();
        const { fiscalYear, period } = await this.resolvePostingContext(date, manager);
        const description = this.feeDescription(order);

        // DR product inventory (cost) / CR supplier control (factory) or internal fee account (in-house).
        const journal = await this.journalService.createSystemJournalEntry(
          {
            sourceType: JournalSourceType.MANUFACTURING,
            sourceId: order.id,
            sourceNumber: order.orderNumber,
            entryDate: date,
            fiscalYearId: fiscalYear.id,
            accountingPeriodId: period.id,
            branchId: order.branchId,
            description,
            lines: [
              {
                accountId: productCostAcc,
                debit: fee,
                credit: 0,
                productId: order.productId,
                description: `تحميل رسوم التصنيع على تكلفة ${order.productName ?? 'المنتج'} — أمر ${order.orderNumber ?? ''}`,
              },
              supplier
                ? { accountId: creditAcc, debit: 0, credit: fee, supplierId: order.factorySupplierId, description }
                : { accountId: creditAcc, debit: 0, credit: fee, description: `رسوم تصنيع داخلية — أمر ${order.orderNumber ?? ''}` },
            ],
            actorId,
          },
          manager,
        );
        journalId = journal.id;
        if (supplier) {
          await this.supplierLedger.record(
            {
              supplierId: order.factorySupplierId!,
              transactionDate: date,
              type: SupplierTransactionType.MANUFACTURING_FEE,
              sourceType: JournalSourceType.MANUFACTURING,
              sourceId: order.id,
              sourceNumber: order.orderNumber,
              debit: 0,
              credit: fee,
              description,
              actorId,
            },
            manager,
          );
        }
      }

      // The components are held for this order from now on: still on hand, but no
      // longer free for invoices / transfers / other orders. Production issues them.
      await this.reserveComponentsWithin(order, manager);

      order.status = ManufacturingOrderStatus.IN_PROGRESS;
      order.startedAt = order.startedAt ?? new Date();
      order.feeJournalEntryId = journalId;
      order.feeBookedAt = journalId ? new Date() : null;
      order.factorySupplierName = supplier?.name ?? order.factorySupplierName;
      order.updatedBy = actorId ?? null;
      return manager.getRepository(ManufacturingOrder).save(order);
    });
  }

  // =========================================================
  // ADJUST BOOKED FEE — the fee changed while the order is in progress
  // =========================================================
  /**
   * The fee was posted at start (product cost ↔ factory/internal fee account).
   * Changing it before production posts ONLY the difference, immediately:
   *   increase → DR product cost / CR factory (supplier) or internal fee account
   *   decrease → the reverse
   * plus an ADJUSTMENT row on the factory's statement. The order's fee becomes the
   * new value, so production later compares against it (no double counting).
   */
  async adjustBookedFee(
    orderId: string,
    newFeeTotal: number,
    actorId?: string,
    branchScope: string[] | null = null,
  ): Promise<ManufacturingOrder> {
    return this.dataSource.transaction((manager) => this.adjustBookedFeeWithin(orderId, newFeeTotal, manager, { actorId, branchScope }));
  }

  /** Same as adjustBookedFee, inside the CALLER's transaction (e.g. a sales return that stops part of the order). */
  async adjustBookedFeeWithin(
    orderId: string,
    newFeeTotal: number,
    manager: EntityManager,
    opts: { actorId?: string; branchScope?: string[] | null; date?: string; reason?: string } = {},
  ): Promise<ManufacturingOrder> {
    const actorId = opts.actorId;
    const branchScope = opts.branchScope ?? null;
    {
      const order = await manager.findOne(ManufacturingOrder, { where: { id: orderId }, lock: { mode: 'pessimistic_write' } });
      if (!order || !isWithinBranchScope(order.branchId, branchScope)) throw new NotFoundException('لم يتم العثور على أمر التصنيع');
      if (order.status !== ManufacturingOrderStatus.IN_PROGRESS || !order.feeJournalEntryId) {
        throw new BadRequestException('تسوية رسوم التصنيع متاحة فقط لأمر قيد التنفيذ رُحّلت رسومه عند البدء');
      }
      const oldFee = round2(order.manufacturingFee ?? 0);
      const newFee = round2(newFeeTotal);
      if (newFee < 0) throw new BadRequestException('رسوم التصنيع لا يمكن أن تكون سالبة');
      if (order.factorySupplierId && newFee <= 0) {
        throw new BadRequestException('لا يمكن تصفير رسوم أمر تصنيع لدى مصنع خارجي — ألغِ الأمر بدلاً من ذلك');
      }
      const diff = round2(newFee - oldFee);
      if (Math.abs(diff) < 0.005) return order;

      const settings = await manager.getRepository(AccountingSetting).findOne({ where: {} });
      if (!settings) throw new BadRequestException('يجب ضبط إعدادات المحاسبة أولاً');
      const product = await manager.getRepository(Product).findOne({ where: { id: order.productId } });
      if (!product) throw new BadRequestException('المنتج المُصنّع غير موجود');
      await applyEffectiveAccounts([product], manager);
      const productCostAcc = product.inventoryAccountId ?? settings.finishedGoodsInventoryAccountId;
      if (!productCostAcc) throw new BadRequestException(missingAccountMessage('inventory', product.name));
      const supplierId = order.factorySupplierId;
      const feeAcc = supplierId ? settings.supplierControlAccountId : settings.manufacturingFeeAccountId;
      if (!feeAcc) {
        throw new BadRequestException(
          supplierId ? 'حساب مراقبة الموردين غير محدد في إعدادات المحاسبة' : 'حساب رسوم التصنيع (داخلي) غير محدد في إعدادات المحاسبة',
        );
      }

      const date = opts.date ?? todayIso();
      const { fiscalYear, period } = await this.resolvePostingContext(date, manager);
      const productName = order.productName ?? product.name;
      const orderNo = order.orderNumber ?? '';
      const amount = Math.abs(diff);
      const up = diff > 0;
      const description =
        `تسوية رسوم تصنيع — ${productName} — أمر تصنيع ${orderNo}: ` +
        `من ${oldFee.toFixed(2)} إلى ${newFee.toFixed(2)} (${up ? 'زيادة' : 'تخفيض'} ${amount.toFixed(2)})` +
        ` — العميل: ${order.customerName ?? '—'} — فاتورة: ${order.sourceNumber ?? '—'}` +
        (opts.reason ? ` — ${opts.reason}` : '');
      const costLine = up
        ? `زيادة رسوم التصنيع على تكلفة ${productName} — أمر تصنيع ${orderNo}`
        : `تخفيض رسوم التصنيع من تكلفة ${productName} — أمر تصنيع ${orderNo}`;
      const feeLine = supplierId
        ? `${up ? 'زيادة' : 'تخفيض'} رسوم تصنيع ${productName} المستحقة للمصنع — أمر تصنيع ${orderNo}`
        : `${up ? 'زيادة' : 'تخفيض'} رسوم تصنيع داخلية — ${productName} — أمر تصنيع ${orderNo}`;

      const lines: JournalLineInput[] = up
        ? [
            { accountId: productCostAcc, debit: amount, credit: 0, productId: order.productId, description: costLine },
            { accountId: feeAcc, debit: 0, credit: amount, supplierId: supplierId ?? undefined, description: feeLine },
          ]
        : [
            { accountId: feeAcc, debit: amount, credit: 0, supplierId: supplierId ?? undefined, description: feeLine },
            { accountId: productCostAcc, debit: 0, credit: amount, productId: order.productId, description: costLine },
          ];
      await this.journalService.createSystemJournalEntry(
        {
          sourceType: JournalSourceType.MANUFACTURING,
          sourceId: order.id,
          sourceNumber: order.orderNumber,
          entryDate: date,
          fiscalYearId: fiscalYear.id,
          accountingPeriodId: period.id,
          branchId: order.branchId,
          description,
          lines,
          actorId,
        },
        manager,
      );
      if (supplierId) {
        await this.supplierLedger.record(
          {
            supplierId,
            transactionDate: date,
            type: SupplierTransactionType.ADJUSTMENT,
            sourceType: JournalSourceType.MANUFACTURING,
            sourceId: order.id,
            sourceNumber: order.orderNumber,
            debit: up ? 0 : amount,
            credit: up ? amount : 0,
            description,
            actorId,
          },
          manager,
        );
      }

      order.manufacturingFee = newFee;
      order.updatedBy = actorId ?? null;
      return manager.getRepository(ManufacturingOrder).save(order);
    }
  }

  // =========================================================
  // CANCEL — reverses a booked fee first
  // =========================================================
  async cancel(
    orderId: string,
    actorId?: string,
    branchScope: string[] | null = null,
    materialWarehouseId?: string | null,
  ): Promise<ManufacturingOrder> {
    return this.dataSource.transaction((manager) => this.cancelWithin(orderId, manager, { actorId, branchScope, materialWarehouseId }));
  }

  /**
   * Cancel inside the CALLER's transaction (e.g. reversing the sales invoice that
   * created the order). Reverses the start fee entry and every fee adjustment,
   * and the factory's ledger, dated `date` (default today).
   */
  async cancelWithin(
    orderId: string,
    manager: EntityManager,
    opts: { actorId?: string; branchScope?: string[] | null; date?: string; reason?: string; materialWarehouseId?: string | null } = {},
  ): Promise<ManufacturingOrder> {
    const actorId = opts.actorId;
    const branchScope = opts.branchScope ?? null;
    {
      const order = await manager.findOne(ManufacturingOrder, { where: { id: orderId }, lock: { mode: 'pessimistic_write' } });
      if (!order || !isWithinBranchScope(order.branchId, branchScope)) throw new NotFoundException('لم يتم العثور على أمر التصنيع');
      if (order.status === ManufacturingOrderStatus.CANCELLED) throw new BadRequestException('الأمر ملغى بالفعل');
      if (order.status === ManufacturingOrderStatus.PRODUCED || order.status === ManufacturingOrderStatus.DONE) {
        throw new BadRequestException('لا يمكن إلغاء أمر تم إنتاجه');
      }

      // Undo whatever "start" posted (fee → product cost / supplier or internal
      // fee account) by mirroring that journal, so the reversal always matches it.
      const wagesBooked = await this.stages.hasBookedWages(order.id, manager);
      if (order.feeJournalEntryId || wagesBooked) {
        // The start entry plus any fee adjustments / stage wages made while in progress — all
        // posted, not-yet-reversed manufacturing entries of this (unproduced) order.
        const feeEntries = await manager.getRepository(JournalEntry).find({
          where: {
            sourceType: JournalSourceType.MANUFACTURING,
            sourceId: order.id,
            status: JournalEntryStatus.POSTED,
          },
          order: { createdAt: 'ASC' },
        });
        const toReverse = feeEntries.filter((e) => !e.reversalOfJournalEntryId);
        if (order.feeJournalEntryId && !toReverse.some((e) => e.id === order.feeJournalEntryId)) {
          throw new BadRequestException('تعذّر إيجاد قيد رسوم التصنيع الأصلي');
        }
        const fee = round2(order.manufacturingFee ?? 0); // current fee = start fee ± adjustments
        const date = opts.date ?? todayIso();
        const { fiscalYear, period } = await this.resolvePostingContext(date, manager);
        const description = `إلغاء ${this.feeDescription(order)}${opts.reason ? ' — ' + opts.reason : ''}`;
        for (const entry of toReverse) {
          const original = await this.journalService.findWithLines(entry.id);
          if (!original) throw new BadRequestException('تعذّر إيجاد قيد رسوم التصنيع الأصلي');
          const reversal = await this.journalService.createSystemJournalEntry(
            {
              sourceType: JournalSourceType.MANUFACTURING,
              sourceId: order.id,
              sourceNumber: order.orderNumber,
              entryDate: date,
              fiscalYearId: fiscalYear.id,
              accountingPeriodId: period.id,
              branchId: order.branchId,
              description,
              lines: original.lines.map((l) => ({
                accountId: l.accountId,
                debit: l.credit,
                credit: l.debit,
                description: l.description ? `عكس: ${l.description}` : description,
                supplierId: l.supplierId,
                employeeId: l.employeeId,
                productId: l.productId,
                warehouseId: l.warehouseId,
              })),
              actorId,
              reversalOfJournalEntryId: original.id,
            },
            manager,
          );
          await this.journalService.markEntryReversed(original.id, reversal.id, 'إلغاء أمر التصنيع', actorId, manager);
        }
        if (wagesBooked) await this.stages.clearBookedWages(order.id, manager);
        if (order.factorySupplierId && order.feeJournalEntryId) {
          await this.supplierLedger.record(
            {
              supplierId: order.factorySupplierId,
              transactionDate: date,
              type: SupplierTransactionType.REVERSAL,
              sourceType: JournalSourceType.MANUFACTURING,
              sourceId: order.id,
              sourceNumber: order.orderNumber,
              debit: fee,
              credit: 0,
              description,
              actorId,
            },
            manager,
          );
        }
      }

      // The held components are free again.
      await this.releaseComponentsWithin(order.id, manager);

      // Material bought straight onto the order still exists → into a warehouse at its cost.
      await this.releaseDirectMaterialsWithin(order, manager, {
        date: opts.date ?? todayIso(),
        warehouseId: opts.materialWarehouseId ?? null,
        actorId,
        reason: opts.reason ?? 'إلغاء أمر التصنيع',
      });

      order.status = ManufacturingOrderStatus.CANCELLED;
      order.updatedBy = actorId ?? null;
      if (opts.reason) order.notes = [order.notes, opts.reason].filter(Boolean).join(' — ');
      return manager.getRepository(ManufacturingOrder).save(order);
    }
  }

  // =========================================================
  // REVERSE PRODUCTION
  // =========================================================
  /**
   * Undo an executed production in one transaction, then CANCEL the order:
   *  - the finished product leaves the warehouse at the exact unit cost it entered at;
   *  - every component returns to its warehouse at the cost it was consumed at;
   *  - every posted manufacturing entry of the order (start fee, fee adjustments,
   *    the production entry) is mirrored and marked reversed;
   *  - the factory's statement gets the fee back.
   * The linked delivery line then offers «أمر تصنيع جديد» / «تسليم من المخزون».
   * Refused once anything was delivered from the order.
   */
  async reverseProduction(
    orderId: string,
    input: { reversalDate: string; reason: string; materialWarehouseId?: string | null },
    actorId?: string,
    branchScope: string[] | null = null,
  ): Promise<ManufacturingOrder> {
    return this.dataSource.transaction(async (manager) => {
      const order = await manager.findOne(ManufacturingOrder, {
        where: { id: orderId },
        relations: { components: true },
        lock: { mode: 'pessimistic_write' },
      });
      if (!order || !isWithinBranchScope(order.branchId, branchScope)) throw new NotFoundException('لم يتم العثور على أمر التصنيع');
      if ((order.status !== ManufacturingOrderStatus.PRODUCED && order.status !== ManufacturingOrderStatus.DONE) || !order.producedAt) {
        throw new BadRequestException('عكس الإنتاج متاح لأمر تم تنفيذ إنتاجه فقط');
      }
      if (!order.warehouseId) throw new BadRequestException('مخزن الإنتاج غير محدد على الأمر');
      const reason = input.reason.trim();
      const date = input.reversalDate;

      // Nothing may have been handed to the customer from this order.
      const lines = await manager.getRepository(SalesDeliveryItem).find({ where: { manufacturingOrderId: order.id } });
      const delivered = round3(lines.reduce((s, l) => s + (Number(l.deliveredQuantity) || 0), 0));
      if (delivered > 0) {
        throw new BadRequestException(`تم تسليم ${delivered} من إنتاج هذا الأمر للعميل — اعكس التسليم من إذن التسليم أولاً`);
      }

      const { fiscalYear, period } = await this.resolvePostingContext(date, manager);
      const ref = { sourceType: JournalSourceType.MANUFACTURING, sourceId: order.id, sourceNumber: order.orderNumber, movementDate: date, actorId };

      // 1) Finished product out, at exactly the cost it was produced at.
      const unitCost = order.quantity > 0 ? round2(Number(order.totalCost) / Number(order.quantity)) : 0;
      // Units still held for the customer leave the «مصنّع لعملاء» balance; any
      // produced for stock leave regular stock (at the same order cost).
      const held = round3(Math.min(Number(order.toOrderQuantity) || 0, order.quantity));
      const fromStock = round3(order.quantity - held);
      const out = { warehouseId: order.warehouseId, productId: order.productId, productName: order.productName ?? undefined, exactUnitCost: unitCost };
      if (held > 0) await this.stockService.issueMadeToOrder([{ ...out, quantity: held }], manager, { ...ref, movementType: StockMovementType.MANUFACTURING });
      if (fromStock > 0) {
        await this.stockService.issue([{ ...out, quantity: fromStock }], manager, { ...ref, movementType: StockMovementType.MANUFACTURING, respectReservations: true });
      }
      order.toOrderQuantity = 0;

      // 2) Components back to their warehouses at their consumed cost.
      const back = (order.components ?? []).filter((c) => (Number(c.quantity) || 0) > 0);
      if (back.length) {
        await this.stockService.receive(
          back.map((c) => ({
            warehouseId: c.warehouseId ?? order.warehouseId!,
            productId: c.componentProductId,
            productName: c.componentProductName ?? undefined,
            quantity: Number(c.quantity),
            unitCost: Number(c.unitCost) || 0,
          })),
          manager,
          { ...ref, movementType: StockMovementType.MANUFACTURING },
        );
      }

      // 3) Mirror every posted, not-yet-reversed manufacturing entry of the order.
      const entries = await manager.getRepository(JournalEntry).find({
        where: { sourceType: JournalSourceType.MANUFACTURING, sourceId: order.id, status: JournalEntryStatus.POSTED },
        order: { createdAt: 'ASC' },
      });
      const description = `عكس إنتاج أمر التصنيع ${order.orderNumber ?? ''} — ${reason}`;
      for (const entry of entries.filter((e) => !e.reversalOfJournalEntryId)) {
        const original = await this.journalService.findWithLines(entry.id);
        if (!original) throw new BadRequestException('تعذّر إيجاد قيد أمر التصنيع الأصلي');
        const reversal = await this.journalService.createSystemJournalEntry(
          {
            sourceType: JournalSourceType.MANUFACTURING,
            sourceId: order.id,
            sourceNumber: order.orderNumber,
            entryDate: date,
            fiscalYearId: fiscalYear.id,
            accountingPeriodId: period.id,
            branchId: order.branchId,
            description,
            lines: original.lines.map((l) => ({
              accountId: l.accountId,
              debit: l.credit,
              credit: l.debit,
              description: l.description ? `عكس: ${l.description}` : description,
              supplierId: l.supplierId,
              employeeId: l.employeeId,
              productId: l.productId,
              warehouseId: l.warehouseId,
            })),
            actorId,
            reversalOfJournalEntryId: original.id,
          },
          manager,
        );
        await this.journalService.markEntryReversed(original.id, reversal.id, 'عكس إنتاج أمر التصنيع', actorId, manager);
      }
      // Stage wages were among the mirrored entries → no longer owed to the workers.
      await this.stages.clearBookedWages(order.id, manager);

      // 3b) Material bought straight onto the order: its cost left the warehouse inside the
      //     finished product (step 1) but still sits in the product cost account → it goes
      //     back into a warehouse as the material it is, at its purchase cost.
      await this.releaseDirectMaterialsWithin(order, manager, {
        date,
        warehouseId: input.materialWarehouseId ?? null,
        actorId,
        reason: `عكس الإنتاج — ${reason}`,
      });

      // 4) The factory's statement: the whole fee (start ± adjustments) comes back.
      const fee = round2(order.manufacturingFee ?? 0);
      if (order.factorySupplierId && fee > 0) {
        await this.supplierLedger.record(
          {
            supplierId: order.factorySupplierId,
            transactionDate: date,
            type: SupplierTransactionType.REVERSAL,
            sourceType: JournalSourceType.MANUFACTURING,
            sourceId: order.id,
            sourceNumber: order.orderNumber,
            debit: fee,
            credit: 0,
            description: `عكس ${this.feeDescription(order)} — ${reason}`,
            actorId,
          },
          manager,
        );
      }

      // 5) The order is cancelled; its delivery line now asks for a new order or stock.
      order.status = ManufacturingOrderStatus.CANCELLED;
      order.doneAt = null;
      order.updatedBy = actorId ?? null;
      order.notes = [order.notes, `عكس الإنتاج بتاريخ ${date}: ${reason}`].filter(Boolean).join(' — ');
      await manager.getRepository(ManufacturingOrder).save(order);

      return manager.findOne(ManufacturingOrder, { where: { id: orderId }, relations: { components: true } }) as Promise<ManufacturingOrder>;
    });
  }

  // =========================================================
  // PRODUCE
  // =========================================================
  async produce(
    orderId: string,
    dto: ProduceManufacturingOrderDto,
    actorId?: string,
    branchScope: string[] | null = null,
  ): Promise<ManufacturingOrder> {
    return this.dataSource.transaction(async (manager) => {
      const order = await manager.findOne(ManufacturingOrder, {
        where: { id: orderId },
        relations: { components: true },
        lock: { mode: 'pessimistic_write' },
      });
      if (!order || !isWithinBranchScope(order.branchId, branchScope)) {
        throw new NotFoundException('لم يتم العثور على أمر التصنيع');
      }
      if (order.status === ManufacturingOrderStatus.PRODUCED) throw new BadRequestException('تم إنتاج هذا الأمر بالفعل');
      // Repair path: older screens could mark an order «منتهٍ» without producing it
      // (no stock in / components out). Such an order may still be produced.
      const doneWithoutProduction = order.status === ManufacturingOrderStatus.DONE && !order.producedAt;
      if (order.status === ManufacturingOrderStatus.DONE && !doneWithoutProduction) throw new BadRequestException('الأمر منتهٍ');
      if (order.status === ManufacturingOrderStatus.CANCELLED) throw new BadRequestException('الأمر ملغى');
      if (order.status !== ManufacturingOrderStatus.IN_PROGRESS && !doneWithoutProduction) {
        throw new BadRequestException('ابدأ التنفيذ أولاً — تنفيذ الإنتاج متاح للأوامر قيد التنفيذ فقط');
      }
      if (order.quantity <= 0) throw new BadRequestException('كمية الإنتاج غير صالحة');
      // Internal production stages: the product goes to the warehouse only once all are done.
      await this.stages.assertAllDone(order.id, manager);

      // Snapshot of the estimate as it stood before production (the stored plan at
      // today's costs) — kept so estimated vs actual can be compared later.
      const estimatedCost = await this.estimatedTotal(order, manager);

      // The order's own hold is released first, so its components can be issued below
      // (the issue still refuses stock reserved for invoices / other orders).
      await this.releaseComponentsWithin(order.id, manager, order.components);

      // Components: an optional override at production time, else the stored BOM.
      const components = dto.components?.length
        ? await this.rebuildComponents(order, dto.components, manager)
        : order.components;
      // Keep the order holding the rows it really consumed: saving it later with the list
      // loaded above would unlink the rebuilt rows (cascade), and «عكس الإنتاج» would then
      // have no components to put back into the warehouse.
      order.components = components;
      const date = dto.productionDate;
      const warehouseId = dto.warehouseId;

      // Fee/supplier. Once the fee was booked at start the FACTORY is locked, but the
      // final fee may still change at production (the actual price often differs):
      // the difference is posted here as an adjustment (product cost ↔ supplier/fee acc).
      const feeBooked = !!order.feeJournalEntryId;
      const bookedFee = feeBooked ? round2(order.manufacturingFee ?? 0) : 0;
      // In-house production carries no fee (an older order whose fee was booked at start keeps it).
      const withFactory = feeBooked ? !!order.factorySupplierId : !!(dto.factorySupplierId ?? order.factorySupplierId);
      const fee = feeBooked || withFactory ? round2(dto.manufacturingFee ?? order.manufacturingFee ?? 0) : 0;
      const feeDiff = feeBooked ? round2(fee - bookedFee) : 0;
      if (fee < 0) throw new BadRequestException('رسوم التصنيع لا يمكن أن تكون سالبة');
      const factoryId = feeBooked ? order.factorySupplierId : (dto.factorySupplierId ?? order.factorySupplierId ?? null);
      if (feeBooked) {
        if (dto.factorySupplierId !== undefined && (dto.factorySupplierId ?? null) !== factoryId) {
          throw new BadRequestException('المورّد مُرحّلة عليه الرسوم عند بدء التنفيذ ولا يمكن تغييره هنا');
        }
      }
      // Raw material bought straight onto the order (already in the product cost account).
      const directCost = await directMaterialCostOf(manager, order.id);
      // Workers' wages booked on the stages (already in the product cost account too).
      const laborCost = await this.stages.laborCostOf(order.id, manager);
      // A production must have something to it: components, a fee, direct material or wages.
      if (!components.length && fee <= 0 && directCost <= 0 && laborCost <= 0) {
        throw new BadRequestException('لا يمكن التصنيع بدون مكوّنات وبدون رسوم — أضف مكوّنات أو رسوم تصنيع');
      }

      const { fiscalYear, period } = await this.resolvePostingContext(date, manager);
      const settings = await manager.getRepository(AccountingSetting).findOne({ where: {} });
      if (!settings) throw new BadRequestException('يجب ضبط إعدادات المحاسبة أولاً');

      const product = await manager.getRepository(Product).findOne({ where: { id: order.productId } });
      if (!product) throw new BadRequestException('المنتج المُصنّع غير موجود');
      if (!product.trackInventory) throw new BadRequestException(`المنتج "${product.name}" ليس صنفاً مخزنياً`);
      await applyEffectiveAccounts([product], manager);

      const finishedAcc = product.inventoryAccountId ?? settings.finishedGoodsInventoryAccountId;
      if (!finishedAcc) throw new BadRequestException(missingAccountMessage('inventory', product.name));

      // Each component leaves ITS OWN inventory account (category -> product ->
      // raw-material / finished-goods default), not one blanket raw-material account.
      const componentIds = [...new Set(components.map((c) => c.componentProductId))];
      const componentProducts = componentIds.length
        ? await manager.getRepository(Product).find({ where: { id: In(componentIds) } })
        : [];
      await applyEffectiveAccounts(componentProducts, manager);
      const componentById = new Map(componentProducts.map((cp) => [cp.id, cp]));
      const componentInventoryAcc = (productId: string): string => {
        const cp = componentById.get(productId);
        const byType =
          cp?.productType === ProductType.RAW_MATERIAL
            ? settings.rawMaterialInventoryAccountId
            : settings.finishedGoodsInventoryAccountId;
        const acc = cp?.inventoryAccountId ?? byType ?? settings.rawMaterialInventoryAccountId;
        if (!acc) throw new BadRequestException(missingAccountMessage('inventory', cp?.name ?? productId));
        return acc;
      };
      // Validate up-front, before any stock moves.
      components.forEach((c) => componentInventoryAcc(c.componentProductId));

      let supplier: Supplier | null = null;
      if (factoryId) {
        supplier = await manager.getRepository(Supplier).findOne({ where: { id: factoryId } });
        if (!supplier) throw new BadRequestException('المصنع (المورّد) غير موجود');
      }
      // Fee credit: booked-at-start → clear the manufacturing-fee account; factory
      // not yet booked → supplier control; in-house → manufacturing-fee account.
      const bookNow = !feeBooked && !!factoryId;
      const feeAcc = bookNow ? settings.supplierControlAccountId : settings.manufacturingFeeAccountId;
      // Fee changed after it was booked at start → the difference hits the same
      // counter-account the start posting used (supplier control for a factory,
      // the internal manufacturing-fee account in-house).
      const adjustAcc = factoryId ? settings.supplierControlAccountId : settings.manufacturingFeeAccountId;
      if (Math.abs(feeDiff) >= 0.005 && !adjustAcc) {
        throw new BadRequestException(factoryId ? 'حساب مراقبة الموردين غير محدد في إعدادات المحاسبة' : 'حساب رسوم التصنيع غير محدد في إعدادات المحاسبة');
      }
      // Booked at start → already in the product's cost account; no fee account needed here.
      if (fee > 0 && !feeBooked && !feeAcc) {
        throw new BadRequestException(
          bookNow ? 'حساب مراقبة الموردين غير محدد في إعدادات المحاسبة' : 'حساب رسوم التصنيع غير محدد في إعدادات المحاسبة',
        );
      }

      // 1) Consume each component out of ITS OWN warehouse (fallback: the output warehouse).
      const stockLines: StockLineInput[] = components.map((c) => ({
        warehouseId: c.warehouseId ?? warehouseId,
        productId: c.componentProductId,
        productName: c.componentProductName ?? undefined,
        quantity: c.quantity,
      }));
      const issued = await this.stockService.issue(stockLines, manager, {
        movementType: StockMovementType.MANUFACTURING,
        sourceType: JournalSourceType.MANUFACTURING,
        sourceId: order.id,
        sourceNumber: order.orderNumber,
        movementDate: date,
        actorId,
        // Components can't consume stock already reserved for customers' invoices.
        respectReservations: true,
      });
      components.forEach((c, i) => {
        c.unitCost = issued[i].unitCost;
        c.lineCost = round2(c.quantity * issued[i].unitCost);
      });
      const componentCost = round2(components.reduce((s, c) => s + c.lineCost, 0));
      // Cost = consumed components + manufacturing fee + material bought straight onto
      // the order (exact purchase cost). The manufactured product's own master cost
      // price is NOT used — its value is what goes into it here.
      const totalCost = round2(componentCost + fee + directCost + laborCost);
      const unitCost = round2(totalCost / order.quantity);

      // 2) Produce the finished product into the warehouse at the computed cost.
      //    Made for a customer (still owed on its delivery order) → the separate
      //    «مصنّع لعملاء» balance: not for sale, not averaged, leaves at this cost.
      //    Anything not owed (made for stock, or the customer cancelled part) →
      //    regular stock, averaged in like any receipt.
      const owedLines = order.salesInvoiceItemId
        ? await manager.getRepository(SalesDeliveryItem).find({ where: { salesInvoiceItemId: order.salesInvoiceItemId, lineType: SalesLineType.MANUFACTURING } })
        : [];
      const owedNow = round3(owedLines.reduce((s, l) => s + Math.max(0, (Number(l.orderedQuantity) || 0) - (Number(l.deliveredQuantity) || 0) - (Number(l.cancelledQuantity) || 0)), 0));
      const toOrder = round3(Math.min(order.quantity, owedNow));
      const forStock = round3(order.quantity - toOrder);
      const stockRef = {
        movementType: StockMovementType.MANUFACTURING,
        sourceType: JournalSourceType.MANUFACTURING,
        sourceId: order.id,
        sourceNumber: order.orderNumber,
        movementDate: date,
        actorId,
      };
      const line = { warehouseId, productId: order.productId, productName: order.productName ?? undefined, unitCost };
      if (toOrder > 0) await this.stockService.receiveMadeToOrder([{ ...line, quantity: toOrder }], manager, stockRef);
      if (forStock > 0) await this.stockService.receive([{ ...line, quantity: forStock }], manager, stockRef);
      order.toOrderQuantity = toOrder;

      // 3) Production journal — DR finished goods (total); CR raw materials
      //    (components); CR the fee (clearing account when booked at start).
      const orderRef = `أمر تصنيع ${order.orderNumber ?? ''}`;
      // The fee booked at start already sits in the product's cost account, so
      // production only moves the consumed components into finished goods.
      // A raised fee adds its difference to finished goods here; a lowered one is
      // credited back out of finished goods (separate line below).
      // Direct material was debited to this account when its purchase was posted → never again here.
      const bookedIntoFinished = feeBooked ? round2(componentCost + Math.max(feeDiff, 0)) : round2(componentCost + fee);
      const lines: JournalLineInput[] = [];
      if (bookedIntoFinished > 0) {
        lines.push({ accountId: finishedAcc, debit: bookedIntoFinished, credit: 0, productId: order.productId, warehouseId, description: `إنتاج ${order.productName ?? ''} (${order.quantity}) — ${orderRef}` });
      }
      if (componentCost > 0) {
        const creditByAcc = new Map<string, number>();
        for (const c of components) {
          const acc = componentInventoryAcc(c.componentProductId);
          creditByAcc.set(acc, round2((creditByAcc.get(acc) ?? 0) + c.lineCost));
        }
        for (const [accountId, credit] of creditByAcc) {
          if (credit > 0) lines.push({ accountId, debit: 0, credit, warehouseId, description: `صرف خامات للإنتاج — ${orderRef}` });
        }
      }
      if (fee > 0 && !feeBooked) {
        lines.push({
          accountId: feeAcc!,
          debit: 0,
          credit: fee,
          supplierId: bookNow ? factoryId! : undefined,
          description: bookNow ? `رسوم تصنيع مستحقة للمورد — ${orderRef}` : `تحميل رسوم التصنيع على المنتج — ${orderRef}`,
        });
      }
      if (feeBooked && Math.abs(feeDiff) >= 0.005) {
        const ref = `فرق رسوم التصنيع (${bookedFee} ← ${fee}) — ${orderRef}`;
        if (feeDiff > 0) {
          // DR finished goods (in bookedIntoFinished above) / CR supplier (or fee account)
          lines.push({ accountId: adjustAcc!, debit: 0, credit: feeDiff, supplierId: factoryId ?? undefined, description: `زيادة ${ref}` });
        } else {
          const back = Math.abs(feeDiff);
          lines.push({ accountId: adjustAcc!, debit: back, credit: 0, supplierId: factoryId ?? undefined, description: `تخفيض ${ref}` });
          lines.push({ accountId: finishedAcc, debit: 0, credit: back, productId: order.productId, warehouseId, description: `تخفيض تكلفة المنتج — ${ref}` });
        }
      }
      // Fee-only order whose fee was booked at start (and unchanged) → nothing left to post here.
      const journal = lines.length
        ? await this.journalService.createSystemJournalEntry(
            {
              sourceType: JournalSourceType.MANUFACTURING,
              sourceId: order.id,
              sourceNumber: order.orderNumber,
              entryDate: date,
              fiscalYearId: fiscalYear.id,
              accountingPeriodId: period.id,
              branchId: order.branchId,
              description: `أمر تصنيع ${order.orderNumber ?? ''} — إنتاج ${order.productName ?? ''} — العميل: ${order.customerName ?? '—'} — فاتورة: ${order.sourceNumber ?? '—'}`,
              lines,
              actorId,
            },
            manager,
          )
        : null;

      // 4) Factory payable — only when it was NOT already booked at start.
      if (bookNow && fee > 0) {
        await this.supplierLedger.record(
          {
            supplierId: factoryId!,
            transactionDate: date,
            type: SupplierTransactionType.MANUFACTURING_FEE,
            sourceType: JournalSourceType.MANUFACTURING,
            sourceId: order.id,
            sourceNumber: order.orderNumber,
            debit: 0,
            credit: fee,
            description: this.feeDescription(order),
            actorId,
          },
          manager,
        );
      }

      // 4b) Fee changed after start on a factory order → adjust the supplier's statement.
      if (feeBooked && factoryId && Math.abs(feeDiff) >= 0.005) {
        await this.supplierLedger.record(
          {
            supplierId: factoryId,
            transactionDate: date,
            type: SupplierTransactionType.ADJUSTMENT,
            sourceType: JournalSourceType.MANUFACTURING,
            sourceId: order.id,
            sourceNumber: order.orderNumber,
            debit: feeDiff < 0 ? Math.abs(feeDiff) : 0,
            credit: feeDiff > 0 ? feeDiff : 0,
            description: `تعديل رسوم التصنيع عند الإنتاج (${bookedFee} ← ${fee}) — ${this.feeDescription(order)}`,
            actorId,
          },
          manager,
        );
      }

      // 5) Persist the order + components.
      await manager.getRepository(ManufacturingOrderComponent).save(components);
      order.status = ManufacturingOrderStatus.PRODUCED;
      order.warehouseId = warehouseId;
      order.manufacturingFee = fee;
      order.factorySupplierId = factoryId;
      order.factorySupplierName = supplier?.name ?? order.factorySupplierName ?? null;
      order.directMaterialCost = directCost;
      order.laborCost = laborCost;
      order.totalCost = totalCost;
      order.estimatedCost = estimatedCost;
      order.journalEntryId = journal?.id ?? null;
      order.accountingPeriodId = period.id;
      order.producedAt = new Date();
      if (!order.startedAt) order.startedAt = new Date();
      order.updatedBy = actorId ?? null;
      await manager.getRepository(ManufacturingOrder).save(order);

      // The invoice line now carries the order's ACTUAL cost (components consumed + fee).
      await this.syncInvoiceLineCost(order, round2(totalCost / order.quantity), date, 'actual', actorId, manager);

      // 6) Hand the produced goods to the linked delivery line. When the customer
      //    already returned that quantity (closed on the delivery order, production
      //    continued into stock) there is nothing to deliver — the order is finished.
      const owed = await this.linkDeliveryLine(order, warehouseId, manager);
      if (owed === 0) {
        order.status = ManufacturingOrderStatus.DONE;
        order.doneAt = new Date();
        await manager.getRepository(ManufacturingOrder).save(order);
      }

      return manager.findOne(ManufacturingOrder, {
        where: { id: orderId },
        relations: { components: true },
      }) as Promise<ManufacturingOrder>;
    });
  }

  // =========================================================
  // COMPONENT RESERVATIONS — held from START until PRODUCE / CANCEL
  // =========================================================
  /**
   * Hold each component line of the order in its warehouse (soft reservation:
   * `reservedQuantity` on the balance — no movement, no entry). A line without a
   * warehouse takes the one with the most FREE stock of it (the order's branch
   * first) and keeps it, so production consumes from where it was held. Holding
   * more than is free is allowed (material still to be bought), like invoices.
   * `strict` = a line with no warehouse and no stock anywhere is refused; off →
   * that line is just not held.
   */
  async reserveComponentsWithin(order: ManufacturingOrder, manager: EntityManager, opts: { strict?: boolean } = {}): Promise<void> {
    const strict = opts.strict ?? true;
    const repo = manager.getRepository(ManufacturingOrderComponent);
    const rows = await repo.find({ where: { manufacturingOrderId: order.id } });
    const changed: ManufacturingOrderComponent[] = [];
    for (const c of rows) {
      const quantity = round3(Number(c.quantity) || 0);
      if (quantity <= 0 || (Number(c.reservedQuantity) || 0) > 0) continue;
      let warehouseId = c.warehouseId ?? order.warehouseId ?? null;
      if (!warehouseId) {
        warehouseId = await this.freestWarehouseOf(c.componentProductId, order.branchId ?? null, manager);
        if (warehouseId) c.warehouseId = warehouseId;
      }
      if (!warehouseId) {
        if (!strict) continue;
        throw new BadRequestException(
          `حدد المخزن الذي يُصرف منه المكوّن «${c.componentProductName ?? ''}» (لا يوجد له رصيد في أي مخزن) — المكوّنات تُحجز عند بدء التنفيذ`,
        );
      }
      await this.stockService.reserve([{ warehouseId, productId: c.componentProductId, productName: c.componentProductName ?? undefined, quantity }], manager);
      c.reservedQuantity = quantity;
      c.reservedWarehouseId = warehouseId;
      changed.push(c);
    }
    if (changed.length) await repo.save(changed);
  }

  /**
   * Release whatever the order's component lines hold. `rows` = already-loaded
   * entities to update in place (so a later save of them keeps the release).
   */
  async releaseComponentsWithin(orderId: string, manager: EntityManager, rows?: ManufacturingOrderComponent[]): Promise<void> {
    const repo = manager.getRepository(ManufacturingOrderComponent);
    const list = rows ?? (await repo.find({ where: { manufacturingOrderId: orderId } }));
    const changed: ManufacturingOrderComponent[] = [];
    for (const c of list) {
      const held = round3(Number(c.reservedQuantity) || 0);
      if (held <= 0) continue;
      if (c.reservedWarehouseId) {
        await this.stockService.releaseReservation([{ warehouseId: c.reservedWarehouseId, productId: c.componentProductId, quantity: held }], manager);
      }
      c.reservedQuantity = 0;
      c.reservedWarehouseId = null;
      changed.push(c);
    }
    if (changed.length) await repo.save(changed);
  }

  /** Re-hold an in-progress order's components after its lines / quantities changed. */
  async rereserveComponentsWithin(orderId: string, manager: EntityManager, opts: { strict?: boolean } = {}): Promise<void> {
    const order = await manager.findOne(ManufacturingOrder, { where: { id: orderId } });
    await this.releaseComponentsWithin(orderId, manager);
    if (order?.status === ManufacturingOrderStatus.IN_PROGRESS) await this.reserveComponentsWithin(order, manager, opts);
  }

  /** The active warehouse with the most free stock of a product (the branch's own first). */
  private async freestWarehouseOf(productId: string, branchId: string | null, manager: EntityManager): Promise<string | null> {
    const qb = manager
      .getRepository(WarehouseStock)
      .createQueryBuilder('s')
      .innerJoin(Warehouse, 'w', 'w.id = s.warehouseId AND w.isActive = 1')
      .select('s.warehouseId', 'warehouseId')
      .addSelect(branchId ? 'CASE WHEN w.branchId = :branchId THEN 0 ELSE 1 END' : '0', 'away')
      .addSelect('s.quantity - s.reservedQuantity', 'free')
      .where('s.productId = :productId', { productId })
      .andWhere('s.quantity - s.reservedQuantity > 0')
      .orderBy('away', 'ASC')
      .addOrderBy('free', 'DESC')
      .limit(1);
    if (branchId) qb.setParameter('branchId', branchId);
    const row = await qb.getRawOne<{ warehouseId: string }>();
    return row?.warehouseId ?? null;
  }

  /** Replace the stored components with an at-production override. */
  private async rebuildComponents(
    order: ManufacturingOrder,
    override: ProduceManufacturingOrderDto['components'],
    manager: EntityManager,
  ): Promise<ManufacturingOrderComponent[]> {
    const compRepo = manager.getRepository(ManufacturingOrderComponent);
    await compRepo.delete({ manufacturingOrderId: order.id });
    const ids = override!.map((c) => c.componentProductId);
    const products = await manager.getRepository(Product).find({ where: { id: In(ids) }, relations: { unit: true } });
    const pMap = new Map(products.map((p): [string, Product] => [p.id, p]));
    const rows = override!.map((c, i) =>
      compRepo.create({
        manufacturingOrderId: order.id,
        lineNumber: i + 1,
        componentProductId: c.componentProductId,
        componentProductName: pMap.get(c.componentProductId)?.name ?? null,
        unitName: pMap.get(c.componentProductId)?.unit?.name ?? null,
        quantity: round3(c.quantity),
        warehouseId: c.warehouseId ?? null,
      }),
    );
    return compRepo.save(rows);
  }

  /** Assign the produced warehouse to the manufacturing delivery line so it can
   *  now be confirmed (issued) like a stock line. */
  private async linkDeliveryLine(order: ManufacturingOrder, warehouseId: string, manager: EntityManager): Promise<number | null> {
    if (!order.salesInvoiceItemId) return null;
    const repo = manager.getRepository(SalesDeliveryItem);
    const items = await repo.find({
      where: { salesInvoiceItemId: order.salesInvoiceItemId, lineType: SalesLineType.MANUFACTURING },
    });
    for (const it of items) {
      it.warehouseId = warehouseId;
      it.manufacturingOrderId = order.id;
    }
    if (!items.length) return null;
    await repo.save(items);
    // quantity still owed to the customer on those lines
    return round3(items.reduce((sum, it) => sum + Math.max(0, (Number(it.orderedQuantity) || 0) - (Number(it.deliveredQuantity) || 0) - (Number(it.cancelledQuantity) || 0)), 0));
  }

  /**
   * After an order's components / quantities / fee are edited (before production):
   * re-estimate its cost and bring the invoice line's cost to it.
   */
  async syncEstimateAfterEdit(orderId: string, actorId?: string): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const order = await manager.findOne(ManufacturingOrder, { where: { id: orderId }, relations: { components: true }, lock: { mode: 'pessimistic_write' } });
      if (!order || order.quantity <= 0) return;
      if (order.status !== ManufacturingOrderStatus.NEW && order.status !== ManufacturingOrderStatus.IN_PROGRESS) return;
      const total = await this.estimatedTotal(order, manager);
      const today = todayIso();
      await this.syncInvoiceLineCost(order, round2(total / order.quantity), today, 'estimate', actorId, manager);
    });
  }

  /**
   * Read-only: today's estimated total cost of each order (same rule as the
   * invoice-line estimate) — for reports. Orders not found are left out.
   */
  async estimatedTotals(orderIds: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (!orderIds.length) return out;
    const manager = this.dataSource.manager;
    const orders = await manager.find(ManufacturingOrder, { where: { id: In(orderIds) }, relations: { components: true } });
    for (const o of orders) out.set(o.id, await this.estimatedTotal(o, manager));
    return out;
  }

  /** Estimated cost of an unproduced order: components at today's cost + fee + direct material. */
  private async estimatedTotal(order: ManufacturingOrder, manager: EntityManager): Promise<number> {
    let components = 0;
    for (const c of order.components ?? []) {
      const cost = (await unitCostsOf(manager, [c.componentProductId], c.warehouseId ?? null)).get(c.componentProductId)?.cost ?? 0;
      components += (Number(c.quantity) || 0) * cost;
    }
    const labor = await this.stages.plannedLaborOf(order, manager);
    return round2(components + (Number(order.manufacturingFee) || 0) + (Number(order.directMaterialCost) || 0) + labor);
  }

  // =========================================================
  // DIRECT MATERIAL (raw material bought straight onto the order)
  // =========================================================
  /**
   * Inside the caller's transaction (a purchase / purchase return being posted or
   * reversed): recompute the order's direct material cost from its documents and,
   * while the order is unproduced, bring the sales-invoice cost estimate to it
   * («تسوية تكلفة مبيعات» dated `date`).
   */
  async refreshDirectMaterialWithin(orderId: string, manager: EntityManager, opts: { date: string; actorId?: string }): Promise<void> {
    const order = await manager.findOne(ManufacturingOrder, { where: { id: orderId }, relations: { components: true }, lock: { mode: 'pessimistic_write' } });
    if (!order) return;
    order.directMaterialCost = await directMaterialCostOf(manager, order.id);
    await manager.update(ManufacturingOrder, order.id, { directMaterialCost: order.directMaterialCost, updatedBy: opts.actorId ?? null });
    if ((order.status === ManufacturingOrderStatus.NEW || order.status === ManufacturingOrderStatus.IN_PROGRESS) && order.quantity > 0) {
      const total = await this.estimatedTotal(order, manager);
      await this.syncInvoiceLineCost(order, round2(total / order.quantity), opts.date, 'estimate', opts.actorId, manager);
    }
  }

  /**
   * The order is being cancelled (or its production reversed): the material bought
   * straight onto it physically exists, so what is left of it (bought − returned)
   * moves into a warehouse at exactly the cost it was bought at:
   *  stock IN (each material at its purchase net unit cost), and
   *  DR the material's inventory account / CR the product cost account it sat in.
   * Default warehouse: the purchase invoice's own.
   */
  private async releaseDirectMaterialsWithin(
    order: ManufacturingOrder,
    manager: EntityManager,
    opts: { date: string; warehouseId?: string | null; actorId?: string; reason?: string },
  ): Promise<void> {
    const lines = (await directMaterialLinesOf(manager, order.id)).filter(
      (l) => !l.releasedAt && round3(l.quantity - l.returnedQuantity) > 0 && l.netCost > 0,
    );
    if (!lines.length) return;
    const settings = await manager.getRepository(AccountingSetting).findOne({ where: {} });
    if (!settings) throw new BadRequestException('يجب ضبط إعدادات المحاسبة أولاً');
    const ids = [...new Set([order.productId, ...lines.map((l) => l.productId)])];
    const products = await manager.getRepository(Product).find({ where: { id: In(ids) }, withDeleted: true });
    await applyEffectiveAccounts(products, manager);
    const byId = new Map(products.map((p) => [p.id, p]));
    const orderProduct = byId.get(order.productId);
    const productCostAcc = orderProduct?.inventoryAccountId ?? settings.finishedGoodsInventoryAccountId;
    if (!productCostAcc) throw new BadRequestException(missingAccountMessage('inventory', order.productName ?? ''));
    const materialAcc = (productId: string): string => {
      const p = byId.get(productId);
      const acc = p?.inventoryAccountId ?? (p?.productType === ProductType.RAW_MATERIAL ? settings.rawMaterialInventoryAccountId : settings.finishedGoodsInventoryAccountId);
      if (!acc) throw new BadRequestException(missingAccountMessage('inventory', p?.name ?? productId));
      return acc;
    };
    const { fiscalYear, period } = await this.resolvePostingContext(opts.date, manager);
    const orderRef = `أمر تصنيع ${order.orderNumber ?? ''}`;

    const moves = lines.map((l) => {
      const qty = round3(l.quantity - l.returnedQuantity);
      return { line: l, qty, value: l.netCost, warehouseId: opts.warehouseId || l.invoiceWarehouseId };
    });
    await this.stockService.receive(
      moves.map((m) => ({ warehouseId: m.warehouseId, productId: m.line.productId, productName: m.line.productName ?? undefined, quantity: m.qty, unitCost: round2(m.value / m.qty) })),
      manager,
      { movementType: StockMovementType.MANUFACTURING, sourceType: JournalSourceType.MANUFACTURING, sourceId: order.id, sourceNumber: order.orderNumber, movementDate: opts.date, actorId: opts.actorId },
    );
    const total = round2(moves.reduce((s, m) => s + m.value, 0));
    const entryLines: JournalLineInput[] = moves.map((m) => ({
      accountId: materialAcc(m.line.productId),
      debit: m.value,
      credit: 0,
      productId: m.line.productId,
      warehouseId: m.warehouseId,
      description: `إرجاع خامة «${m.line.productName ?? ''}${m.line.description ? ' — ' + m.line.description : ''}» للمخزن بعد إلغاء ${orderRef}`,
    }));
    entryLines.push({ accountId: productCostAcc, debit: 0, credit: total, productId: order.productId, description: `خامات مباشرة خرجت من تكلفة ${order.productName ?? 'المنتج'} — ${orderRef}` });
    await this.journalService.createSystemJournalEntry(
      {
        sourceType: JournalSourceType.MANUFACTURING,
        sourceId: order.id,
        sourceNumber: order.orderNumber,
        entryDate: opts.date,
        fiscalYearId: fiscalYear.id,
        accountingPeriodId: period.id,
        branchId: order.branchId,
        description: `نقل الخامات المشتراة مباشرة لـ ${orderRef} إلى المخزن${opts.reason ? ' — ' + opts.reason : ''}`,
        lines: entryLines,
        actorId: opts.actorId ?? null,
      },
      manager,
    );
    const now = new Date();
    for (const m of moves) {
      await manager.update(PurchaseInvoiceItem, m.line.purchaseInvoiceItemId, { releasedWarehouseId: m.warehouseId, releasedAt: now });
    }
  }

  /**
   * A manufactured product's cost of sales comes from ITS order (components + fee),
   * never the warehouse average. Brings the cost booked with the invoice line to
   * `unitCost` × the quantity still open on it (not delivered / not returned), posting
   * the difference: DR/CR cost of sales ↔ «بضاعة مباعة لم تُسلَّم». The entry is filed
   * under the invoice, so reversing the invoice reverses it too.
   *
   * The FIRST cost ever booked for the line (nothing accrued yet — e.g. the order had
   * no fee/components when the invoice was posted) is dated at the invoice date when
   * that period is still open, so the cost sits in the same month as the revenue.
   * Later revisions are real changes and keep `date`.
   */
  private async syncInvoiceLineCost(
    order: ManufacturingOrder,
    unitCost: number,
    date: string,
    kind: 'estimate' | 'actual',
    actorId: string | undefined,
    manager: EntityManager,
  ): Promise<void> {
    if (!order.salesInvoiceItemId || !(unitCost >= 0)) return;
    const item = await manager.findOne(SalesInvoiceItem, { where: { id: order.salesInvoiceItemId }, lock: { mode: 'pessimistic_write' } });
    if (!item || item.lineType !== SalesLineType.MANUFACTURING) return;
    const invoice = await manager.findOne(SalesInvoice, { where: { id: item.salesInvoiceId } });
    if (!invoice || invoice.status !== SalesInvoiceStatus.POSTED) return;
    const settings = await manager.getRepository(AccountingSetting).findOne({ where: {} });
    const clearing = settings?.goodsSoldNotDeliveredAccountId;
    if (!settings || !clearing) return; // cost is booked at delivery only — nothing accrued to adjust

    const openQty = Math.round((Number(item.quantity) - (Number(item.deliveredQuantity) || 0) - (Number(item.cogsReleasedQty) || 0)) * 1000) / 1000;
    if (openQty <= 0) return;
    const currentOpen = round2((Number(item.cogsAccrued) || 0) - (Number(item.cogsAccruedSettled) || 0));
    const delta = round2(unitCost * openQty - currentOpen);
    item.cogsSource = kind === 'actual' ? 'manufacturing_order' : item.cogsSource && item.cogsSource.startsWith('manufacturing') ? item.cogsSource : 'manufacturing';
    if (Math.abs(delta) >= 0.005) {
      const product = await manager.getRepository(Product).findOne({ where: { id: item.productId } });
      if (product) await applyEffectiveAccounts([product], manager);
      const cogsAcc = product?.cogsAccountId ?? settings.costOfGoodsSoldAccountId;
      if (!cogsAcc) throw new BadRequestException(missingAccountMessage('cogs', product?.name ?? ''));
      const firstCost = !(Number(item.cogsAccrued) || 0) && !(Number(item.cogsAccruedSettled) || 0) && delta > 0;
      const invoiceDate = invoice.invoiceDate ? String(invoice.invoiceDate).slice(0, 10) : null;
      const atInvoice = firstCost && invoiceDate && invoiceDate < date ? await this.openPostingContext(invoiceDate, manager) : null;
      const entryDate = atInvoice ? invoiceDate! : date;
      const { fiscalYear, period } = atInvoice ?? (await this.resolvePostingContext(date, manager));
      const what = `${item.productName ?? product?.name ?? ''} — أمر تصنيع ${order.orderNumber ?? ''} — فاتورة ${invoice.invoiceNumber ?? ''}`;
      const label = kind === 'actual' ? 'التكلفة الفعلية للإنتاج' : 'تعديل أمر التصنيع';
      const abs = Math.abs(delta);
      await this.journalService.createSystemJournalEntry(
        {
          sourceType: JournalSourceType.SALES_INVOICE,
          sourceId: invoice.id,
          sourceNumber: invoice.invoiceNumber,
          entryDate,
          fiscalYearId: fiscalYear.id,
          accountingPeriodId: period.id,
          branchId: invoice.branchId,
          description: `تسوية تكلفة مبيعات (${label}) — ${what}`,
          lines: [
            { accountId: cogsAcc, debit: delta > 0 ? abs : 0, credit: delta < 0 ? abs : 0, productId: item.productId, description: `تكلفة مبيعات — ${what}` },
            { accountId: clearing, debit: delta < 0 ? abs : 0, credit: delta > 0 ? abs : 0, productId: item.productId, description: `بضاعة مباعة لم تُسلَّم — ${what}` },
          ],
          actorId: actorId ?? null,
        },
        manager,
      );
      item.cogsAccrued = round2((Number(item.cogsAccrued) || 0) + delta);
    }
    await manager.getRepository(SalesInvoiceItem).save(item);
  }

  private async resolvePostingContext(
    date: string,
    manager: EntityManager,
  ): Promise<{ fiscalYear: FiscalYear; period: AccountingPeriod }> {
    const period = await manager
      .getRepository(AccountingPeriod)
      .createQueryBuilder('p')
      .where('p.startDate <= :d AND p.endDate >= :d', { d: date })
      .andWhere('p.isClosed = false')
      .getOne();
    if (!period) throw new BadRequestException('لا توجد فترة محاسبية مفتوحة تشمل هذا التاريخ');
    const fiscalYear = await manager.getRepository(FiscalYear).findOne({ where: { id: period.fiscalYearId } });
    if (!fiscalYear) throw new NotFoundException('السنة المالية غير موجودة');
    if (fiscalYear.isClosed) throw new BadRequestException('السنة المالية مغلقة');
    return { fiscalYear, period };
  }

  /** Like resolvePostingContext, but null (instead of an error) when the date's period or year is closed. */
  private async openPostingContext(
    date: string,
    manager: EntityManager,
  ): Promise<{ fiscalYear: FiscalYear; period: AccountingPeriod } | null> {
    try {
      return await this.resolvePostingContext(date, manager);
    } catch (e) {
      if (e instanceof BadRequestException || e instanceof NotFoundException) return null;
      throw e;
    }
  }
}
