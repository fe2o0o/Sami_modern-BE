import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DataSource, EntityManager, In } from 'typeorm';
import { isWithinBranchScope } from '../../common/utils/branch-scope.util';
import { SalesInvoice } from './entities/sales-invoice.entity';
import { SalesInvoiceItem } from './entities/sales-invoice-item.entity';
import { SalesInvoiceItemComponent } from './entities/sales-invoice-item-component.entity';
import { SalesDeliveryStatus, SalesInvoiceStatus, SalesLineType, SalesPaymentType } from './enums/sales-invoice.enum';
import { ReverseSalesInvoiceDto } from './dto/reverse-sales-invoice.dto';
import { round2 } from './sales-math';

function round3(v: number): number { return Math.round((v + Number.EPSILON) * 1000) / 1000; }
import { Product } from '../product/entities/product.entity';
import { applyEffectiveAccounts } from '../product/product-accounts';
import { Customer } from '../customer/entities/customer.entity';
import { ProductType } from '../product/enums/product-type.enum';
import { AccountingSetting } from '../accounting-setting/entities/accounting-setting.entity';
import { FiscalYear } from '../fiscal-year/entities/fiscal-year.entity';
import { AccountingPeriod } from '../accounting-period/entities/accounting-period.entity';
import { StockLineInput, StockService } from '../stock/stock.service';
import { StockMovementType } from '../stock/enums/stock.enum';
import { SequenceService } from '../sequence/sequence.service';
import { CustomerLedgerService } from '../customer/customer-ledger.service';
import { CustomerTransactionType } from '../customer/enums/customer-transaction.enum';
import { CashSubledgerService } from '../cash-subledger/cash-subledger.service';
import { ManufacturingService } from '../manufacturing/manufacturing.service';
import { ManufacturingProductionService } from '../manufacturing/manufacturing-production.service';
import { ManufacturingOrder } from '../manufacturing/entities/manufacturing-order.entity';
import { ManufacturingOrderStatus } from '../manufacturing/enums/manufacturing.enum';
import { SalesDelivery } from '../sales-delivery/entities/sales-delivery.entity';
import { SalesDeliveryStatus as DeliveryNoteStatus } from '../sales-delivery/enums/sales-delivery.enum';
import { SalesReturn } from '../sales-return/entities/sales-return.entity';
import { SalesReturnStatus } from '../sales-return/enums/sales-return.enum';
import {
  JournalEntryService,
  JournalLineInput,
} from '../journal-entry/journal-entry.service';
import { JournalEntryStatus, JournalSourceType } from '../journal-entry/enums/journal-entry.enum';
import { JournalEntry } from '../journal-entry/entities/journal-entry.entity';
import { JournalLineBuilder } from '../journal-entry/journal-line-builder';
import { SalesDeliveryService } from '../sales-delivery/sales-delivery.service';
import { ProductComponent } from '../product/entities/product-component.entity';
import { ProductStage } from '../product/entities/product-stage.entity';
import { WarehouseStock } from '../stock/entities/warehouse-stock.entity';
import { noCostMessage, stockLinesWithoutCost } from './product-unit-cost.util';
import { missingAccountMessage } from '../product/product-accounts';
import { buildReversalLines } from '../journal-entry/journal-entry.rules';

/**
 * Owns the accounting/inventory side-effects of a sales invoice. Posting and
 * reversal each run inside ONE transaction: if any step (stock, subledger,
 * journal) throws, everything rolls back — an invoice is never POSTED with a
 * missing journal or an un-issued stock line. Accounting records are created
 * only through the central {@link JournalEntryService}; this service never
 * inserts journal rows itself.
 */
@Injectable()
export class SalesInvoicePostingService {
  constructor(
    private readonly stockService: StockService,
    private readonly sequenceService: SequenceService,
    private readonly customerLedger: CustomerLedgerService,
    private readonly cashSubledger: CashSubledgerService,
    private readonly manufacturingService: ManufacturingService,
    private readonly journalService: JournalEntryService,
    private readonly salesDeliveryService: SalesDeliveryService,
    private readonly dataSource: DataSource,
    private readonly manufacturingProduction: ManufacturingProductionService,
  ) {}

  // =========================================================
  // REVERSAL IMPACT — what reversing would touch (drives the confirm dialog)
  // =========================================================
  async reversalImpact(id: string, branchScope: string[] | null = null) {
    const invoice = await this.dataSource.getRepository(SalesInvoice).findOne({ where: { id }, relations: { items: true } });
    if (!invoice || !isWithinBranchScope(invoice.branchId, branchScope)) {
      throw new NotFoundException('لم يتم العثور على فاتورة المبيعات');
    }
    const deliveredQuantity = invoice.items.reduce((s, i) => s + (Number(i.deliveredQuantity) || 0), 0);
    const [deliveries, orders, returns] = await Promise.all([
      this.dataSource.getRepository(SalesDelivery).find({ where: { salesInvoiceId: id } }),
      this.dataSource.getRepository(ManufacturingOrder).find({ where: { sourceType: JournalSourceType.SALES_INVOICE, sourceId: id } }),
      this.dataSource.getRepository(SalesReturn).find({ where: { salesInvoiceId: id, status: SalesReturnStatus.POSTED } }),
    ]);
    return {
      invoiceId: id,
      invoiceNumber: invoice.invoiceNumber,
      status: invoice.status,
      deliveredQuantity: Math.round(deliveredQuantity * 1000) / 1000,
      postedReturns: returns.map((r) => ({ id: r.id, returnNumber: r.returnNumber })),
      deliveryNotes: deliveries.map((d) => ({ id: d.id, deliveryNumber: d.deliveryNumber, status: d.status })),
      manufacturingOrders: orders.map((o) => ({
        id: o.id,
        orderNumber: o.orderNumber,
        productName: o.productName,
        quantity: o.quantity,
        status: o.status,
        manufacturingFee: o.manufacturingFee,
        feeBooked: !!o.feeJournalEntryId,
        factorySupplierName: o.factorySupplierName,
        /** NEW / IN PROGRESS need a decision (cancel or keep). */
        needsDecision: o.status === ManufacturingOrderStatus.NEW || o.status === ManufacturingOrderStatus.IN_PROGRESS,
      })),
    };
  }

  // =========================================================
  // POST
  // =========================================================
  /**
   * @param opts.allowOversell the user saw and accepted that some quantities are
   *   above what's available (stock − reserved): they're reserved anyway and the
   *   difference is delivered once procured. Without it such a post is refused, so
   *   overselling is never silent (QA M2).
   */
  async post(
    id: string,
    actorId?: string,
    branchScope: string[] | null = null,
    opts: { allowOversell?: boolean } = {},
  ): Promise<SalesInvoice> {
    const invoice = await this.dataSource.transaction(async (manager) => {
      const invoice = await this.lockInvoice(manager, id);
      if (!isWithinBranchScope(invoice.branchId, branchScope)) {
        throw new NotFoundException('لم يتم العثور على فاتورة المبيعات');
      }
      if (invoice.status !== SalesInvoiceStatus.DRAFT) {
        throw new BadRequestException('لا يمكن ترحيل فاتورة غير مسودة');
      }
      const items = invoice.items ?? [];
      if (!items.length) {
        throw new BadRequestException('لا يمكن ترحيل فاتورة بدون أصناف');
      }

      const { fiscalYear } = await this.assertOpenPostingContext(
        invoice.fiscalYearId,
        invoice.accountingPeriodId,
        invoice.invoiceDate,
        manager,
      );

      const settings = await manager.getRepository(AccountingSetting).findOne({ where: {} });
      if (!settings) throw new BadRequestException('يجب ضبط إعدادات المحاسبة أولاً');

      // Cash sale with no explicit cash account → fall back to the default cash
      // account from Accounting Settings (so the user never has to pick one).
      if (invoice.paymentType === SalesPaymentType.CASH && !invoice.cashAccountId) {
        invoice.cashAccountId = settings.defaultCashAccountId;
      }

      const products = await this.loadProducts(items.map((i) => i.productId), manager);

      // All account mappings must resolve BEFORE we touch stock.
      this.validateAccounts(invoice, items, products, settings);
      const noCost = await stockLinesWithoutCost(
        manager,
        items.filter((i) => i.lineType === SalesLineType.STOCK && products.get(i.productId)?.trackInventory),
      );
      if (noCost.length) throw new BadRequestException(noCostMessage([...new Set(noCost.map((i) => i.productName ?? products.get(i.productId)?.name ?? ''))]));
      const quick = invoice.isQuickSale;
      if (quick) {
        if (invoice.paymentType !== SalesPaymentType.CASH) throw new BadRequestException('البيع السريع نقدي فقط');
        const bad = items.find((i) => i.lineType !== SalesLineType.STOCK || !products.get(i.productId)?.trackInventory);
        if (bad) throw new BadRequestException(`البيع السريع من المخزن فقط — «${bad.productName ?? ''}» ليس صنفاً مخزنياً`);
      }
      // A cash sale split over several treasuries / banks must collect exactly the total.
      if (invoice.paymentType === SalesPaymentType.CASH && (invoice.cashSplits?.length ?? 0) > 1) {
        const paid = Math.round(invoice.cashSplits!.reduce((s, p) => s + Number(p.amount), 0) * 100) / 100;
        if (Math.abs(paid - Number(invoice.totalAmount)) > 0.005) {
          throw new BadRequestException(`مجموع المبالغ المحصّلة (${paid.toFixed(2)}) لا يساوي إجمالي الفاتورة (${Number(invoice.totalAmount).toFixed(2)})`);
        }
      }

      // Mint the invoice number up-front so every side-effect shares it.
      const invoiceNumber = await this.sequenceService.nextDocumentNumber('SI', fiscalYear, manager);

      // STOCK lines are RESERVED (soft-held), not issued — the physical issue and
      // the COGS entry happen later on the delivery note. MANUFACTURING lines are
      // made-to-order: they touch no stock and get a linked production order.
      const stockItems = items.filter(
        (i) => i.lineType === SalesLineType.STOCK && products.get(i.productId)?.trackInventory,
      );
      const manufacturingItems = items.filter((i) => i.lineType === SalesLineType.MANUFACTURING);

      const stockLines: StockLineInput[] = stockItems.map((i) => ({
        warehouseId: i.warehouseId!, // guaranteed by validateAccounts for stock lines
        productId: i.productId,
        productName: i.productName ?? products.get(i.productId)?.name,
        quantity: i.quantity,
      }));
      if (stockLines.length && !quick) {
        if (!opts.allowOversell) {
          const short = await this.shortagesOf(stockLines, manager, true);
          if (short.length) throw new BadRequestException(oversellMessage(short));
        }
        // Hold the goods against this invoice; delivery releases the hold.
        await this.stockService.reserve(stockLines, manager);
      }

      // Build + post the balanced journal entry via the central engine. The
      // narration names the customer so the ledger reads without opening the invoice.
      const customer = await manager.getRepository(Customer).findOne({ where: { id: invoice.customerId }, select: { id: true, name: true } });
      // A quick sale names the walk-in customer (the system customer is only a holder).
      // A quick sale to a registered customer has no walk-in name → the customer's own.
      const customerName = quick && invoice.walkInCustomerName
        ? [invoice.walkInCustomerName, invoice.walkInCustomerMobile].filter(Boolean).join(' — ')
        : customer?.name ?? '';
      const paymentLabel = invoice.paymentType === SalesPaymentType.CREDIT ? 'آجل' : 'نقدي';
      const lines = this.buildJournalLines(invoice, items, products, settings, invoiceNumber, customerName);
      if (quick && stockLines.length) {
        // Sold straight from the shelf: issue the goods now (weighted-average cost)
        // and book their cost — DR COGS / CR inventory. No delivery order follows.
        await this.issueQuickSale(stockItems, stockLines, products, settings, invoice, invoiceNumber, lines, actorId, manager);
      }
      // Cost of sales WITH the invoice (when the clearing account is configured):
      // DR the product category's COGS / CR «بضاعة مباعة لم تُسلَّم». Delivery later
      // clears it against inventory at the actual cost (difference → COGS).
      if (settings.goodsSoldNotDeliveredAccountId && !quick) {
        await this.accrueCostOfSales(items, products, settings, invoiceNumber, lines, manager);
      }
      const journalEntry = await this.journalService.createSystemJournalEntry(
        {
          sourceType: JournalSourceType.SALES_INVOICE,
          sourceId: invoice.id,
          sourceNumber: invoiceNumber,
          entryDate: invoice.invoiceDate,
          fiscalYearId: invoice.fiscalYearId,
          accountingPeriodId: invoice.accountingPeriodId,
          branchId: invoice.branchId,
          description: quick
            ? `بيع سريع ${invoiceNumber} — العميل: ${customerName}`
            : `فاتورة مبيعات ${paymentLabel} ${invoiceNumber} — العميل: ${customerName}`,
          lines,
          actorId,
        },
        manager,
      );

      // Credit sale → customer receivable; cash sale → settled immediately.
      if (invoice.paymentType === SalesPaymentType.CREDIT) {
        await this.customerLedger.record(
          {
            customerId: invoice.customerId,
            transactionDate: invoice.invoiceDate,
            type: CustomerTransactionType.SALES_INVOICE,
            sourceType: JournalSourceType.SALES_INVOICE,
            sourceId: invoice.id,
            sourceNumber: invoiceNumber,
            debit: invoice.totalAmount,
            credit: 0,
            description: `فاتورة مبيعات آجلة ${invoiceNumber}`,
            actorId,
          },
          manager,
        );
        invoice.paidAmount = 0;
        invoice.remainingAmount = invoice.totalAmount;
      } else {
        // Cash sale: mirror the cash inflow into the treasury/bank subledger so
        // it appears in the cashbox statement (no extra journal — the entry above
        // already debited the cash account).
        for (const part of this.cashCollections(invoice)) await this.cashSubledger.record(
          {
            cashAccountId: part.cashAccountId,
            treasuryId: part.treasuryId,
            bankAccountId: part.bankAccountId,
            branchId: invoice.branchId,
            documentKind: 'sale_invoice',
            amount: part.amount,
            transactionDate: invoice.invoiceDate,
            sourceType: JournalSourceType.SALES_INVOICE,
            sourceId: invoice.id,
            sourceNumber: invoiceNumber,
            journalEntryId: journalEntry.id,
            description: quick ? `بيع سريع ${invoiceNumber} — ${customerName}` : `فاتورة مبيعات نقدية ${invoiceNumber}`,
            actorId,
          },
          manager,
        );
        // Also mirror the sale into the customer subledger as an invoice debit plus
        // an immediate receipt credit, so a cash sale still appears on the customer
        // statement. Net balance impact is zero (paid on the spot).
        await this.customerLedger.record(
          {
            customerId: invoice.customerId,
            transactionDate: invoice.invoiceDate,
            type: CustomerTransactionType.SALES_INVOICE,
            sourceType: JournalSourceType.SALES_INVOICE,
            sourceId: invoice.id,
            sourceNumber: invoiceNumber,
            debit: invoice.totalAmount,
            credit: 0,
            description: `فاتورة مبيعات نقدية ${invoiceNumber}`,
            actorId,
          },
          manager,
        );
        await this.customerLedger.record(
          {
            customerId: invoice.customerId,
            transactionDate: invoice.invoiceDate,
            type: CustomerTransactionType.RECEIPT,
            sourceType: JournalSourceType.SALES_INVOICE,
            sourceId: invoice.id,
            sourceNumber: invoiceNumber,
            debit: 0,
            credit: invoice.totalAmount,
            description: `تحصيل فاتورة نقدية ${invoiceNumber}`,
            actorId,
          },
          manager,
        );
        invoice.paidAmount = invoice.totalAmount;
        invoice.remainingAmount = 0;
      }

      invoice.invoiceNumber = invoiceNumber;
      invoice.status = SalesInvoiceStatus.POSTED;
      // Stock + manufacturing lines both ship (manufacturing after production);
      // an invoice with neither (service-only) is not applicable for delivery.
      invoice.deliveryStatus = quick
        ? SalesDeliveryStatus.DELIVERED // handed over at the counter
        : stockItems.length || manufacturingItems.length
          ? SalesDeliveryStatus.PENDING
          : SalesDeliveryStatus.NOT_APPLICABLE;
      invoice.journalEntryId = journalEntry.id;
      invoice.postedAt = new Date();
      invoice.postedBy = actorId ?? null;
      invoice.updatedBy = actorId ?? null;

      await manager.getRepository(SalesInvoice).save(invoice);

      // For each made-to-order line, create a linked manufacturing (production)
      // order carrying the customer's specification, traceable to this invoice.
      if (manufacturingItems.length) {
        const customer = await manager
          .getRepository(Customer)
          .findOne({ where: { id: invoice.customerId } });
        for (const item of manufacturingItems) {
          // Per-order BOM entered on the invoice line PER UNIT. createFromInvoiceLine
          // scales it by the order quantity — pass it unscaled (scaling here too
          // doubled every component quantity).
          const lineComponents = await manager
            .getRepository(SalesInvoiceItemComponent)
            .find({ where: { salesInvoiceItemId: item.id }, order: { lineNumber: 'ASC' } });
          const components = lineComponents.map((c) => ({
            componentProductId: c.componentProductId,
            quantity: c.quantity,
            warehouseId: c.warehouseId ?? null,
          }));
          await this.manufacturingService.createFromInvoiceLine(
            {
              productId: item.productId,
              productName: item.productName,
              quantity: item.quantity,
              customerId: invoice.customerId,
              customerName: customer?.name ?? null,
              branchId: invoice.branchId,
              fiscalYearId: invoice.fiscalYearId,
              orderDate: invoice.invoiceDate,
              deliveryDate: item.deliveryDate,
              dimensions: item.dimensions,
              color: item.color,
              material: item.material,
              specifications: item.specifications,
              factorySupplierId: item.factorySupplierId ?? null,
              manufacturingFee: item.manufacturingFee ?? 0,
              sourceType: JournalSourceType.SALES_INVOICE,
              sourceId: invoice.id,
              sourceNumber: invoiceNumber,
              salesInvoiceItemId: item.id,
              accountingPeriodId: invoice.accountingPeriodId,
              components,
              actorId,
            },
            manager,
          );
        }
      }

      return this.reload(manager, id);
    });

    // Auto-create a DRAFT delivery note for the invoice's stock lines (best-effort:
    // a draft has no financial/stock effect, so a failure here never fails posting).
    // A quick sale was handed over at the counter — it gets none.
    if (!invoice.isQuickSale) {
      try {
        await this.salesDeliveryService.autoCreateForInvoice(id, actorId);
      } catch {
        /* non-fatal — a draft has no effect; the user can still create it manually */
      }
    }
    return invoice;
  }

  /**
   * Stock lines of a DRAFT invoice whose quantity is above what's available now
   * (stock − reserved), per warehouse + product — shown before posting.
   */
  async stockCheck(id: string, branchScope: string[] | null = null): Promise<StockShortage[]> {
    const invoice = await this.dataSource.getRepository(SalesInvoice).findOne({ where: { id }, relations: { items: true } });
    if (!invoice || !isWithinBranchScope(invoice.branchId, branchScope)) {
      throw new NotFoundException('لم يتم العثور على فاتورة المبيعات');
    }
    if (invoice.status !== SalesInvoiceStatus.DRAFT || invoice.isQuickSale) return [];
    const manager = this.dataSource.manager;
    const products = await this.loadProducts(invoice.items.map((i) => i.productId), manager);
    const lines: StockLineInput[] = invoice.items
      .filter((i) => i.lineType === SalesLineType.STOCK && products.get(i.productId)?.trackInventory && i.warehouseId)
      .map((i) => ({
        warehouseId: i.warehouseId!,
        productId: i.productId,
        productName: i.productName ?? products.get(i.productId)?.name,
        quantity: i.quantity,
      }));
    return this.shortagesOf(lines, manager, false);
  }

  /** Requested vs available (stock − reserved) per warehouse + product; only the short ones. */
  private async shortagesOf(lines: StockLineInput[], manager: EntityManager, lock: boolean): Promise<StockShortage[]> {
    const wanted = new Map<string, { line: StockLineInput; qty: number }>();
    for (const l of lines) {
      const key = `${l.warehouseId}|${l.productId}`;
      const cur = wanted.get(key);
      if (cur) cur.qty += Number(l.quantity) || 0;
      else wanted.set(key, { line: l, qty: Number(l.quantity) || 0 });
    }
    const repo = manager.getRepository(WarehouseStock);
    const out: StockShortage[] = [];
    for (const { line, qty } of wanted.values()) {
      const row = await repo.findOne({
        where: { warehouseId: line.warehouseId, productId: line.productId },
        ...(lock ? { lock: { mode: 'pessimistic_write' as const } } : {}),
      });
      const available = Math.round(((Number(row?.quantity) || 0) - (Number(row?.reservedQuantity) || 0)) * 1000) / 1000;
      const requested = Math.round(qty * 1000) / 1000;
      if (requested - available > 1e-6) {
        out.push({
          productId: line.productId,
          productName: line.productName ?? '',
          warehouseId: line.warehouseId,
          requested,
          available: Math.max(0, available),
        });
      }
    }
    return out;
  }

  // =========================================================
  // REVERSE
  // =========================================================
  async reverse(
    id: string,
    dto: ReverseSalesInvoiceDto,
    actorId?: string,
    branchScope: string[] | null = null,
  ): Promise<SalesInvoice> {
    return this.dataSource.transaction(async (manager) => {
      const invoice = await this.lockInvoice(manager, id);
      if (!isWithinBranchScope(invoice.branchId, branchScope)) {
        throw new NotFoundException('لم يتم العثور على فاتورة المبيعات');
      }
      if (invoice.status === SalesInvoiceStatus.REVERSED) {
        throw new ConflictException('الفاتورة معكوسة بالفعل');
      }
      if (invoice.status !== SalesInvoiceStatus.POSTED) {
        throw new BadRequestException('لا يمكن عكس فاتورة غير مُرحّلة');
      }

      const period = await this.getOpenPeriod(dto.accountingPeriodId, manager);
      this.assertDateWithin(
        dto.reversalDate,
        period.startDate,
        period.endDate,
        'تاريخ العكس خارج نطاق الفترة المحاسبية المختارة',
      );

      const original = invoice.journalEntryId
        ? await this.journalService.findWithLines(invoice.journalEntryId)
        : null;
      if (!original) throw new BadRequestException('تعذّر إيجاد القيد الأصلي للفاتورة');

      // Goods were only RESERVED (never issued) at post, so reversal releases the
      // hold rather than receiving stock back. A partially/fully delivered invoice
      // cannot be reversed — its delivery notes must be reversed first.
      const deliveredQty = invoice.items.reduce((s, i) => s + (i.deliveredQuantity ?? 0), 0);
      if (deliveredQty > 0 && !invoice.isQuickSale) {
        throw new BadRequestException(
          'لا يمكن عكس فاتورة تم تسليم جزء منها — يجب عكس أذون التسليم المرتبطة بها أولاً',
        );
      }
      // A posted return already credited the customer for part of this invoice —
      // reversing the whole invoice on top of it would credit twice.
      const postedReturn = await manager.getRepository(SalesReturn).findOne({
        where: { salesInvoiceId: invoice.id, status: SalesReturnStatus.POSTED },
      });
      if (postedReturn) {
        throw new BadRequestException(
          `لا يمكن عكس فاتورة عليها مردود مُرحّل (${postedReturn.returnNumber ?? ''}) — اعكس المردود أولاً`,
        );
      }
      // Every open (NEW / IN-PROGRESS) manufacturing order needs an explicit decision.
      const linkedOrders = await manager.getRepository(ManufacturingOrder).find({
        where: { sourceType: JournalSourceType.SALES_INVOICE, sourceId: invoice.id },
      });
      const decisions = new Map((dto.manufacturingDecisions ?? []).map((d) => [d.orderId, d.action]));
      const undecided = linkedOrders.filter(
        (o) => (o.status === ManufacturingOrderStatus.NEW || o.status === ManufacturingOrderStatus.IN_PROGRESS) && !decisions.has(o.id),
      );
      if (undecided.length) {
        throw new BadRequestException(
          `حدّد مصير أوامر التصنيع المرتبطة بالفاتورة (إلغاء أو استمرار): ${undecided.map((o) => o.orderNumber ?? '').join('، ')}`,
        );
      }
      const products = await this.loadProducts(invoice.items.map((i) => i.productId), manager);
      const stockLines: StockLineInput[] = invoice.items
        .filter(
          (i) => i.lineType === SalesLineType.STOCK && products.get(i.productId)?.trackInventory,
        )
        .map((i) => ({
          warehouseId: i.warehouseId!, // stock lines always carry a warehouse
          productId: i.productId,
          quantity: i.quantity,
        }));
      if (stockLines.length && invoice.isQuickSale) {
        // A quick sale issued its goods at posting — take them back at the cost they left at.
        const costById = new Map(invoice.items.map((i): [string, number] => [i.id, Number(i.costAtPost) || 0]));
        const issued = invoice.items.filter((i) => i.lineType === SalesLineType.STOCK && products.get(i.productId)?.trackInventory);
        await this.stockService.receive(
          issued.map((i) => ({ warehouseId: i.warehouseId!, productId: i.productId, quantity: i.quantity, unitCost: costById.get(i.id) ?? 0 })),
          manager,
          {
            movementType: StockMovementType.SALE_REVERSAL,
            sourceType: JournalSourceType.SALES_INVOICE,
            sourceId: invoice.id,
            sourceNumber: invoice.invoiceNumber,
            movementDate: dto.reversalDate,
            actorId,
          },
        );
        for (const i of issued) i.deliveredQuantity = 0;
        await manager.getRepository(SalesInvoiceItem).save(issued);
      } else if (stockLines.length) {
        await this.stockService.releaseReservation(stockLines, manager);
      }

      // Reverse the journal via an opposite POSTED entry.
      const reversalLines: JournalLineInput[] = buildReversalLines(original.lines, 'عكس فاتورة مبيعات');
      const reversalEntry = await this.journalService.createSystemJournalEntry(
        {
          sourceType: JournalSourceType.SALES_INVOICE,
          sourceId: invoice.id,
          sourceNumber: invoice.invoiceNumber,
          entryDate: dto.reversalDate,
          fiscalYearId: period.fiscalYearId,
          accountingPeriodId: period.id,
          branchId: invoice.branchId,
          description: `عكس فاتورة مبيعات ${invoice.invoiceNumber ?? ''} — ${dto.reason}`,
          reversalOfJournalEntryId: original.id,
          lines: reversalLines,
          actorId,
        },
        manager,
      );
      await this.journalService.markEntryReversed(original.id, reversalEntry.id, dto.reason, actorId, manager);

      // Cost adjustments posted later on this invoice (a manufacturing order edited /
      // produced → «تسوية تكلفة مبيعات») are reversed with it.
      const extras = await manager.getRepository(JournalEntry).find({
        where: { sourceType: JournalSourceType.SALES_INVOICE, sourceId: invoice.id, status: JournalEntryStatus.POSTED },
      });
      for (const extra of extras.filter((e) => e.id !== original.id && e.id !== reversalEntry.id && !e.reversalOfJournalEntryId)) {
        const full = await this.journalService.findWithLines(extra.id);
        if (!full) continue;
        const rev = await this.journalService.createSystemJournalEntry(
          {
            sourceType: JournalSourceType.SALES_INVOICE,
            sourceId: invoice.id,
            sourceNumber: invoice.invoiceNumber,
            entryDate: dto.reversalDate,
            fiscalYearId: period.fiscalYearId,
            accountingPeriodId: period.id,
            branchId: invoice.branchId,
            description: `عكس ${full.description ?? 'تسوية تكلفة مبيعات'} — ${dto.reason}`,
            reversalOfJournalEntryId: full.id,
            lines: buildReversalLines(full.lines, 'عكس تسوية تكلفة'),
            actorId,
          },
          manager,
        );
        await this.journalService.markEntryReversed(full.id, rev.id, dto.reason, actorId, manager);
      }

      // Reverse the customer receivable.
      if (invoice.paymentType === SalesPaymentType.CREDIT) {
        await this.customerLedger.record(
          {
            customerId: invoice.customerId,
            transactionDate: dto.reversalDate,
            type: CustomerTransactionType.REVERSAL,
            sourceType: JournalSourceType.SALES_INVOICE,
            sourceId: invoice.id,
            sourceNumber: invoice.invoiceNumber,
            debit: 0,
            credit: invoice.totalAmount,
            description: `عكس فاتورة مبيعات ${invoice.invoiceNumber ?? ''}`,
            actorId,
          },
          manager,
        );
      } else {
        // Cash sale reversal: pull the cash back OUT of the treasury/bank subledger.
        for (const part of this.cashCollections(invoice)) await this.cashSubledger.record(
          {
            cashAccountId: part.cashAccountId,
            treasuryId: part.treasuryId,
            bankAccountId: part.bankAccountId,
            branchId: invoice.branchId,
            documentKind: 'sale_invoice',
            amount: part.amount,
            reversal: true,
            transactionDate: dto.reversalDate,
            sourceType: JournalSourceType.SALES_INVOICE,
            sourceId: invoice.id,
            sourceNumber: invoice.invoiceNumber,
            journalEntryId: reversalEntry.id,
            description: `عكس فاتورة مبيعات نقدية ${invoice.invoiceNumber ?? ''}`,
            actorId,
          },
          manager,
        );
        // Undo the two customer-subledger mirror lines posted for the cash sale
        // (invoice debit + receipt credit), keeping the statement auditable.
        await this.customerLedger.record(
          {
            customerId: invoice.customerId,
            transactionDate: dto.reversalDate,
            type: CustomerTransactionType.REVERSAL,
            sourceType: JournalSourceType.SALES_INVOICE,
            sourceId: invoice.id,
            sourceNumber: invoice.invoiceNumber,
            debit: 0,
            credit: invoice.totalAmount,
            description: `عكس فاتورة مبيعات نقدية ${invoice.invoiceNumber ?? ''}`,
            actorId,
          },
          manager,
        );
        await this.customerLedger.record(
          {
            customerId: invoice.customerId,
            transactionDate: dto.reversalDate,
            type: CustomerTransactionType.REVERSAL,
            sourceType: JournalSourceType.SALES_INVOICE,
            sourceId: invoice.id,
            sourceNumber: invoice.invoiceNumber,
            debit: invoice.totalAmount,
            credit: 0,
            description: `عكس تحصيل فاتورة نقدية ${invoice.invoiceNumber ?? ''}`,
            actorId,
          },
          manager,
        );
      }

      // ── Linked documents ──
      const reasonNote = `عكس فاتورة المبيعات ${invoice.invoiceNumber ?? ''}: ${dto.reason}`;
      // 1) The open delivery note has nothing delivered (checked above) — cancel it.
      const deliveries = await manager.getRepository(SalesDelivery).find({ where: { salesInvoiceId: invoice.id } });
      for (const d of deliveries) {
        if (d.status !== DeliveryNoteStatus.DRAFT) continue;
        d.status = DeliveryNoteStatus.REVERSED;
        d.reversedAt = new Date();
        d.reversedBy = actorId ?? null;
        d.reversalReason = reasonNote;
        await manager.getRepository(SalesDelivery).save(d);
      }
      // 2) Manufacturing orders.
      for (const o of linkedOrders) {
        if (o.status === ManufacturingOrderStatus.CANCELLED) continue;
        const open = o.status === ManufacturingOrderStatus.NEW || o.status === ManufacturingOrderStatus.IN_PROGRESS;
        if (open && decisions.get(o.id) === 'cancel') {
          // Reverses the fee posted at start (+ any adjustments) and the factory's balance.
          await this.manufacturingProduction.cancelWithin(o.id, manager, {
            actorId,
            date: dto.reversalDate,
            reason: reasonNote,
          });
          continue;
        }
        // Keep (or already produced): the order carries on / its goods stay in stock
        // as normal inventory — detach it from the reversed invoice and its delivery.
        o.salesInvoiceItemId = null;
        o.notes = [o.notes, `${reasonNote} — ${open ? 'يستمر التنفيذ ويدخل المنتج المخزون' : 'المنتج المُصنّع يبقى في المخزون'}`]
          .filter(Boolean)
          .join(' — ');
        o.updatedBy = actorId ?? null;
        await manager.getRepository(ManufacturingOrder).save(o);
      }

      invoice.status = SalesInvoiceStatus.REVERSED;
      invoice.reversedAt = new Date();
      invoice.reversedBy = actorId ?? null;
      invoice.reversalReason = dto.reason;
      invoice.reversalJournalEntryId = reversalEntry.id;
      invoice.remainingAmount = 0;
      invoice.updatedBy = actorId ?? null;

      await manager.getRepository(SalesInvoice).save(invoice);
      return this.reload(manager, id);
    });
  }

  // =========================================================
  // ACCOUNTING
  // =========================================================
  /** Aggregate the invoice into balanced, narrated journal lines by account. */
  private buildJournalLines(
    invoice: SalesInvoice,
    items: SalesInvoiceItem[],
    products: Map<string, Product>,
    settings: AccountingSetting,
    invoiceNumber: string,
    customerName: string,
  ): JournalLineInput[] {
    const b = new JournalLineBuilder();
    const ref = `فاتورة مبيعات ${invoiceNumber}`;

    // Debit the receivable (credit sale, tagged with the customer) or cash/bank (cash sale).
    if (invoice.paymentType === SalesPaymentType.CREDIT) {
      b.add(settings.customerControlAccountId!, invoice.totalAmount, 0, `مديونية العميل ${customerName} — ${ref}`, { customerId: invoice.customerId });
    } else {
      for (const part of this.cashCollections(invoice)) {
        // Tagged with the split's treasury / bank when it names one (two splits into
        // different treasuries on one GL account stay two lines).
        b.add(part.cashAccountId, part.amount, 0, `تحصيل نقدي — ${ref} — العميل: ${customerName}`,
          { treasuryId: part.treasuryId ?? null, bankAccountId: part.treasuryId ? null : part.bankAccountId ?? null });
      }
    }

    // Credit revenue (per product's resolved revenue account).
    for (const item of items) {
      const product = products.get(item.productId)!;
      const revenueAccount = product.salesAccountId ?? settings.salesRevenueAccountId!;
      b.add(revenueAccount, 0, item.netBeforeTax, `إيراد مبيعات — ${ref}`);
    }
    // Credit output VAT.
    if (invoice.vatAmount > 0) {
      b.add(settings.outputVatAccountId!, 0, invoice.vatAmount, `ضريبة القيمة المضافة (مخرجات) — ${ref}`);
    }

    // NOTE: COGS + inventory are intentionally NOT booked here. Goods are only
    // reserved at invoice time; the cost of sales is recognised on the delivery
    // note when the stock physically leaves the warehouse.

    // Sales commission: DR commission expense / CR commission payable.
    if (invoice.commissionTotal > 0) {
      b.add(settings.commissionExpenseAccountId!, invoice.commissionTotal, 0, `عمولة مبيعات — ${ref}`);
      b.add(settings.commissionPayableAccountId!, 0, invoice.commissionTotal, `عمولات مبيعات مستحقة — ${ref}`);
    }

    return b.build();
  }

  /**
   * Estimate each goods line's cost at posting and add the accrual lines.
   *  - STOCK (inventory-tracked): quantity × the warehouse's weighted-average cost
   *    (fallback: the product's cost price).
   *  - MANUFACTURING: per-unit BOM (the invoice line's own components, else the
   *    product's default BOM) × quantity × each component's current cost, + the fee.
   *  - SERVICE: nothing.
   * The COGS account is the product category's (inherited) — products are loaded
   * through applyEffectiveAccounts — falling back to the settings default.
   */
  private async accrueCostOfSales(
    items: SalesInvoiceItem[],
    products: Map<string, Product>,
    settings: AccountingSetting,
    invoiceNumber: string,
    lines: JournalLineInput[],
    manager: EntityManager,
  ): Promise<void> {
    const clearing = settings.goodsSoldNotDeliveredAccountId!;
    const stockRepo = manager.getRepository(WarehouseStock);
    const productRepo = manager.getRepository(Product);
    type CostSource = 'warehouse_avg' | 'all_stock_avg' | 'product_card';
    let lastSource: CostSource = 'product_card';
    const unitCostIn = async (productId: string, warehouseId: string | null): Promise<number> => {
      if (warehouseId) {
        const ws = await stockRepo.findOne({ where: { warehouseId, productId } });
        if (ws && Number(ws.avgCost) > 0) {
          lastSource = 'warehouse_avg';
          return Number(ws.avgCost);
        }
      }
      // Any warehouse: quantity-weighted average of the positive balances.
      const rows = (await manager.query(
        'SELECT COALESCE(SUM(quantity * avg_cost) / NULLIF(SUM(quantity), 0), 0) AS c FROM warehouse_stock WHERE product_id = ? AND quantity > 0 AND deleted_at IS NULL',
        [productId],
      )) as Array<{ c: string | null }>;
      const avg = Number(rows[0]?.c ?? 0);
      if (avg > 0) {
        lastSource = 'all_stock_avg';
        return avg;
      }
      lastSource = 'product_card';
      const p = await productRepo.findOne({ where: { id: productId }, select: { id: true, costPrice: true } });
      return Number(p?.costPrice) || 0;
    };

    for (const item of items) {
      const product = products.get(item.productId);
      if (!product) continue;
      let estimate = 0;
      let source: string | null = null;
      if (item.lineType === SalesLineType.STOCK && product.trackInventory) {
        estimate = round2(item.quantity * (await unitCostIn(item.productId, item.warehouseId ?? null)));
        source = lastSource;
      } else if (item.lineType === SalesLineType.MANUFACTURING) {
        const own = await manager.getRepository(SalesInvoiceItemComponent).find({ where: { salesInvoiceItemId: item.id } });
        const bom = own.length
          ? own.map((c) => ({ productId: c.componentProductId, perUnit: Number(c.quantity) || 0, warehouseId: c.warehouseId ?? null }))
          : (await manager.getRepository(ProductComponent).find({ where: { parentProductId: item.productId } })).map((c) => ({
              productId: c.componentProductId,
              perUnit: Number(c.quantity) || 0,
              warehouseId: null as string | null,
            }));
        let components = 0;
        let fromCard = false;
        for (const c of bom) {
          components += c.perUnit * item.quantity * (await unitCostIn(c.productId, c.warehouseId));
          if (lastSource === 'product_card') fromCard = true;
        }
        // Factory → its fee; in-house → the workers' wages of the product's stage route.
        const labour = item.factorySupplierId
          ? Number(item.manufacturingFee) || 0
          : (await manager.getRepository(ProductStage).find({ where: { productId: item.productId } })).reduce(
              (s, st) => s + (Number(st.unitWage) || 0) * (Number(item.quantity) || 0),
              0,
            );
        estimate = round2(components + labour);
        source = !bom.length ? 'manufacturing_fee' : fromCard ? 'manufacturing_card' : 'manufacturing';
      }
      item.cogsAccrued = estimate;
      item.cogsSource = estimate > 0 ? source : null;
      item.cogsAccruedSettled = 0;
      item.cogsReleasedQty = 0;
      if (estimate <= 0) continue;
      const cogsAcc = product.cogsAccountId ?? settings.costOfGoodsSoldAccountId;
      if (!cogsAcc) throw new BadRequestException(`لا يمكن ترحيل فاتورة المبيعات لأن ${missingAccountMessage('cogs', product.name)}`);
      const label = `${item.productName ?? product.name ?? ''} (${item.quantity})`;
      lines.push({ accountId: cogsAcc, debit: estimate, credit: 0, productId: item.productId, description: `تكلفة مبيعات ${label} — فاتورة ${invoiceNumber}${item.lineType === SalesLineType.MANUFACTURING ? ' (تقديرية — تصنيع)' : ''}` });
      lines.push({ accountId: clearing, debit: 0, credit: estimate, productId: item.productId, description: `بضاعة مباعة لم تُسلَّم ${label} — فاتورة ${invoiceNumber}` });
    }
  }

  /** Where a cash sale's money went: the split parts, or the one account for the total. */
  private cashCollections(invoice: SalesInvoice): { cashAccountId: string; treasuryId?: string | null; bankAccountId?: string | null; amount: number }[] {
    const splits = invoice.cashSplits ?? [];
    // One method always takes the full total (stays right if a draft's lines were edited).
    if (splits.length === 1) return [{ ...splits[0], amount: invoice.totalAmount }];
    if (splits.length > 1) return splits.map((p) => ({ ...p, amount: Number(p.amount) }));
    return [{ cashAccountId: invoice.cashAccountId!, amount: invoice.totalAmount }];
  }

  /** Validate every account the posting needs is configured. Arabic messages. */
  private validateAccounts(
    invoice: SalesInvoice,
    items: SalesInvoiceItem[],
    products: Map<string, Product>,
    settings: AccountingSetting,
  ): void {
    const block = (msg: string): never => {
      throw new BadRequestException(`لا يمكن ترحيل فاتورة المبيعات لأن ${msg}`);
    };

    if (invoice.paymentType === SalesPaymentType.CREDIT) {
      if (!settings.customerControlAccountId) block('حساب مراقبة العملاء غير محدد في إعدادات المحاسبة.');
    } else if (!invoice.cashAccountId) {
      block('حساب النقدية الافتراضي غير محدد في إعدادات المحاسبة — يرجى ضبطه أو اختيار حساب للبيع النقدي.');
    }

    for (const item of items) {
      const product = products.get(item.productId);
      if (!product) block('أحد المنتجات غير موجود.');
      const revenue = product!.salesAccountId ?? settings.salesRevenueAccountId;
      if (!revenue) block(missingAccountMessage('revenue', product!.name));

      // Only STOCK lines touch inventory/COGS — manufacturing & service skip these.
      if (item.lineType === SalesLineType.STOCK && product!.trackInventory) {
        if (!item.warehouseId) {
          block(`لم يتم تحديد مخزن للصنف "${product!.name}".`);
        }
        const cogs = product!.cogsAccountId ?? settings.costOfGoodsSoldAccountId;
        if (!cogs) block(missingAccountMessage('cogs', product!.name));
        if (!this.resolveInventoryAccount(product!, settings)) {
          block(missingAccountMessage('inventory', product!.name));
        }
      }
    }

    if (invoice.vatAmount > 0 && !settings.outputVatAccountId) {
      block('حساب ضريبة القيمة المضافة على المبيعات غير محدد في إعدادات المحاسبة.');
    }

    if (invoice.commissionTotal > 0) {
      if (!settings.commissionExpenseAccountId) block('حساب مصروف عمولات المبيعات غير محدد في إعدادات المحاسبة.');
      if (!settings.commissionPayableAccountId) block('حساب عمولات مستحقة للموظفين غير محدد في إعدادات المحاسبة.');
    }
  }

  /**
   * Quick sale: issue the goods now and book their cost (DR the product's COGS /
   * CR its inventory). The issue cost is kept on the line (`costAtPost`, and
   * `cogsAccrued` = the cost booked with the invoice) so returns put the goods
   * back at the same cost and the product reports read it like any invoice cost.
   */
  private async issueQuickSale(
    stockItems: SalesInvoiceItem[],
    stockLines: StockLineInput[],
    products: Map<string, Product>,
    settings: AccountingSetting,
    invoice: SalesInvoice,
    invoiceNumber: string,
    lines: JournalLineInput[],
    actorId: string | undefined,
    manager: EntityManager,
  ): Promise<void> {
    const issued = await this.stockService.issue(stockLines, manager, {
      movementType: StockMovementType.SALE,
      sourceType: JournalSourceType.SALES_INVOICE,
      sourceId: invoice.id,
      sourceNumber: invoiceNumber,
      movementDate: invoice.invoiceDate,
      actorId,
    });
    stockItems.forEach((item, idx) => {
      const product = products.get(item.productId)!;
      const unitCost = Number(issued[idx]?.unitCost) || 0;
      const cost = round2(item.quantity * unitCost);
      item.costAtPost = unitCost;
      item.cogsAccrued = cost;
      item.cogsSource = cost > 0 ? 'stock_issue' : null;
      item.deliveredQuantity = item.quantity;
      if (cost <= 0) return; // no costed receipt yet → goods leave, nothing to book
      const what = `${item.productName ?? product.name} (${item.quantity}) — بيع سريع ${invoiceNumber}`;
      lines.push({ accountId: (product.cogsAccountId ?? settings.costOfGoodsSoldAccountId)!, debit: cost, credit: 0, productId: item.productId, description: `تكلفة بضاعة مباعة — ${what}` });
      lines.push({ accountId: this.resolveInventoryAccount(product, settings)!, debit: 0, credit: cost, productId: item.productId, warehouseId: item.warehouseId, description: `صرف من المخزن — ${what}` });
    });
    await manager.getRepository(SalesInvoiceItem).save(stockItems);
  }

  private resolveInventoryAccount(
    product: Product,
    settings: AccountingSetting,
  ): string | null {
    if (product.inventoryAccountId) return product.inventoryAccountId;
    return product.productType === ProductType.RAW_MATERIAL
      ? settings.rawMaterialInventoryAccountId
      : settings.finishedGoodsInventoryAccountId;
  }

  // =========================================================
  // HELPERS
  // =========================================================
  private async lockInvoice(manager: EntityManager, id: string): Promise<SalesInvoice> {
    const invoice = await manager.findOne(SalesInvoice, {
      where: { id },
      relations: { items: true, commissions: true },
      order: { items: { lineNumber: 'ASC' }, commissions: { lineNumber: 'ASC' } },
      lock: { mode: 'pessimistic_write' },
    });
    if (!invoice) throw new NotFoundException('لم يتم العثور على فاتورة المبيعات');
    return invoice;
  }

  private reload(manager: EntityManager, id: string): Promise<SalesInvoice> {
    return manager.findOne(SalesInvoice, {
      where: { id },
      relations: { items: true },
      order: { items: { lineNumber: 'ASC' } },
    }) as Promise<SalesInvoice>;
  }

  private async loadProducts(
    ids: string[],
    manager: EntityManager,
  ): Promise<Map<string, Product>> {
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
    this.assertDateWithin(entryDate, period.startDate, period.endDate, 'تاريخ الفاتورة خارج نطاق الفترة المحاسبية');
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

/** A stock line asking for more than its warehouse has free. */
export interface StockShortage {
  productId: string;
  productName: string;
  warehouseId: string;
  requested: number;
  available: number;
}

export function oversellMessage(short: StockShortage[]): string {
  const list = short.map((x) => `«${x.productName}»: مطلوب ${x.requested} والمتاح ${x.available}`).join('، ');
  return `كميات تتجاوز المتاح في المخزن: ${list}. أكّد البيع بأكثر من المتاح لترحيل الفاتورة`;
}
