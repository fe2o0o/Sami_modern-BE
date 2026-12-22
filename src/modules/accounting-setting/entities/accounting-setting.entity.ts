import { Column, Entity } from 'typeorm';
import { BaseEntity } from '../../../shared/entities/base.entity';

/**
 * System-wide default accounts used by the transactional modules
 * (sales, purchasing, inventory, treasury, taxes) when posting to the ledger.
 *
 * There is exactly ONE row for the whole company — no create/delete/list, only
 * view + update. Every field stores the **account id** of an active posting
 * account from the chart of accounts; the account code is never stored here.
 */
@Entity('accounting_settings')
export class AccountingSetting extends BaseEntity {
  // ── Sales ──────────────────────────────────────────────
  @Column({ type: 'uuid', nullable: true })
  salesRevenueAccountId!: string | null;

  // NOTE: the generic `purchaseAccountId` was removed — purchases post to the
  // correct inventory/expense account based on the line/item classification,
  // never to a single blanket purchase account.

  // ── Inventory ──────────────────────────────────────────
  @Column({ type: 'uuid', nullable: true })
  rawMaterialInventoryAccountId!: string | null;

  @Column({ type: 'uuid', nullable: true })
  finishedGoodsInventoryAccountId!: string | null;

  @Column({ type: 'uuid', nullable: true })
  costOfGoodsSoldAccountId!: string | null;

  @Column({ type: 'uuid', nullable: true })
  inventoryAdjustmentAccountId!: string | null;

  /** «بضاعة مباعة لم تُسلَّم» — clearing account that lets the cost of sales be
   *  booked WITH the sales invoice (DR COGS / CR this) and cleared on delivery
   *  (DR this / CR inventory). Empty → cost is booked at delivery (legacy). */
  @Column({ type: 'varchar', length: 36, nullable: true })
  goodsSoldNotDeliveredAccountId!: string | null;

  /** «مصاريف مشتريات تحت التسوية»: a purchase invoice's landed expenses (freight …)
   *  pass through it — the payment voucher debits it, the invoice credits it into
   *  the goods' cost. Nets to zero per invoice. Required only for such expenses. */
  @Column({ type: 'varchar', length: 36, nullable: true })
  purchaseExpensesClearingAccountId!: string | null;

  /** «عجز الجرد» — debit side of stock-audit shortages. Empty → adjustment account. */
  @Column({ type: 'varchar', length: 36, nullable: true })
  stockAuditShortageAccountId!: string | null;

  /** «زيادة الجرد» — credit side of stock-audit surpluses. Empty → adjustment account. */
  @Column({ type: 'varchar', length: 36, nullable: true })
  stockAuditSurplusAccountId!: string | null;

  /** Credit account for the manufacturing fee on in-house production (labour /
   *  overhead / applied-manufacturing). For a factory order the fee credits the
   *  supplier control account instead. */
  @Column({ type: 'uuid', nullable: true })
  manufacturingFeeAccountId!: string | null;

  /** «أجور تصنيع مستحقة»: workers' wages on internal production stages, owed per
   *  employee until paid (payroll or a wage payment). Flagged requiresEmployee. */
  @Column({ type: 'uuid', nullable: true })
  manufacturingWagesPayableAccountId!: string | null;

  // ── Customers & Suppliers ──────────────────────────────
  @Column({ type: 'uuid', nullable: true })
  customerControlAccountId!: string | null;

  @Column({ type: 'uuid', nullable: true })
  supplierControlAccountId!: string | null;

  // ── Cash & Banks ───────────────────────────────────────
  @Column({ type: 'uuid', nullable: true })
  defaultCashAccountId!: string | null;

  @Column({ type: 'uuid', nullable: true })
  defaultBankAccountId!: string | null;

  // ── Taxes ──────────────────────────────────────────────
  @Column({ type: 'uuid', nullable: true })
  inputVatAccountId!: string | null;

  @Column({ type: 'uuid', nullable: true })
  outputVatAccountId!: string | null;

  // ── Sales Commission ───────────────────────────────────
  @Column({ type: 'uuid', nullable: true })
  commissionExpenseAccountId!: string | null;

  @Column({ type: 'uuid', nullable: true })
  commissionPayableAccountId!: string | null;

  // ── Employees (HR) ─────────────────────────────────────
  /** Employee advances (سلف) — lines on it carry the employee. */
  @Column({ type: 'varchar', length: 36, nullable: true })
  employeeAdvancesAccountId!: string | null;

  /** Employee custody (عُهد) — lines on it carry the employee. */
  @Column({ type: 'varchar', length: 36, nullable: true })
  employeeCustodyAccountId!: string | null;

  /** Payroll: salaries & allowances expense (a pay component may override it). */
  @Column({ type: 'varchar', length: 36, nullable: true })
  salariesExpenseAccountId!: string | null;

  /** Payroll: net salaries owed to employees until paid (lines carry the employee). */
  @Column({ type: 'varchar', length: 36, nullable: true })
  salariesPayableAccountId!: string | null;

  /** Payroll: deductions withheld (taxes, social insurance…) until remitted. */
  @Column({ type: 'varchar', length: 36, nullable: true })
  payrollDeductionsAccountId!: string | null;

  /** Optional ceiling: an advance may not exceed this × the employee's net salary. */
  @Column({ type: 'decimal', precision: 6, scale: 2, nullable: true })
  maxAdvanceSalaryMultiple!: string | null;

  // ── Opening Balances ───────────────────────────────────
  /** Equity account used to auto-balance opening balances. */
  @Column({ type: 'uuid', nullable: true })
  openingBalanceEquityAccountId!: string | null;

  // ── Year-end closing ───────────────────────────────────
  /** Equity account a fiscal year's net income is closed into when the year is closed. */
  @Column({ type: 'uuid', nullable: true })
  retainedEarningsAccountId!: string | null;

  // ── Cost centers ───────────────────────────────────────
  /** Center for in-house manufacturing orders (and a stage without its own center). */
  @Column({ type: 'varchar', length: 36, nullable: true })
  internalProductionCostCenterId!: string | null;

  /** Center for manufacturing orders made by an outside factory. */
  @Column({ type: 'varchar', length: 36, nullable: true })
  externalManufacturingCostCenterId!: string | null;

  /** When on, every revenue / expense line must end up with a cost center. */
  @Column({ type: 'boolean', default: false })
  requireCostCenter!: boolean;
}
