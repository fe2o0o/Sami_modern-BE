import { Column, Entity, Index, OneToMany } from 'typeorm';
import { BaseEntity } from '../../../shared/entities/base.entity';
import { numericTransformer } from '../../../shared/transformers/numeric.transformer';
import { ManufacturingOrderStatus } from '../enums/manufacturing.enum';
import { ManufacturingOrderComponent } from './manufacturing-order-component.entity';

/**
 * A manufacturing (production) order — a made-to-order production request that
 * captures HOW a product should be produced for a customer (dimensions, color,
 * material, free-text spec, delivery date) and tracks its status. It has NO
 * stock or accounting effect; it is usually created automatically from a sales
 * invoice line flagged as "manufacturing" and linked back to that invoice via
 * `sourceType`/`sourceId`.
 */
@Entity('manufacturing_orders')
export class ManufacturingOrder extends BaseEntity {
  /** Assigned on creation, e.g. MO-2026-000001. */
  @Index({ unique: true })
  @Column({ type: 'varchar', length: 50, nullable: true })
  orderNumber!: string | null;

  @Index()
  @Column({ type: 'date' })
  orderDate!: string;

  /** The base product being produced. */
  @Index()
  @Column({ type: 'uuid' })
  productId!: string;

  @Column({ type: 'varchar', length: 255, nullable: true })
  productName!: string | null;

  /** The customer the production is for (from the invoice, when applicable). */
  @Column({ type: 'uuid', nullable: true })
  customerId!: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  customerName!: string | null;

  @Column({ type: 'decimal', precision: 18, scale: 3, default: 0, transformer: numericTransformer })
  quantity!: number;

  // ── Customer specification ──
  @Column({ type: 'date', nullable: true })
  deliveryDate!: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  dimensions!: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  color!: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  material!: string | null;

  @Column({ type: 'text', nullable: true })
  specifications!: string | null;

  @Index()
  @Column({ type: 'enum', enum: ManufacturingOrderStatus, default: ManufacturingOrderStatus.NEW })
  status!: ManufacturingOrderStatus;

  @Column({ type: 'uuid', nullable: true })
  branchId!: string | null;

  @Column({ type: 'uuid', nullable: true })
  fiscalYearId!: string | null;

  @Column({ type: 'uuid', nullable: true })
  accountingPeriodId!: string | null;

  @Column({ type: 'text', nullable: true })
  notes!: string | null;

  // ── Production inputs ──
  /** Warehouse the components are consumed from and the finished good produced into. */
  @Column({ type: 'uuid', nullable: true })
  warehouseId!: string | null;

  /** Manufacturing fee (labour/overhead, or the factory's charge). */
  @Column({ type: 'decimal', precision: 18, scale: 2, default: 0, transformer: numericTransformer })
  manufacturingFee!: number;

  /** External factory (a supplier) when production is outsourced; null = in-house. */
  @Column({ type: 'uuid', nullable: true })
  factorySupplierId!: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  factorySupplierName!: string | null;

  /** The fee is booked as a supplier payable when execution STARTS (not at
   *  production). These record that posting so produce/cancel can respect it. */
  @Column({ type: 'uuid', nullable: true })
  feeJournalEntryId!: string | null;

  @Column({ type: 'datetime', nullable: true })
  feeBookedAt!: Date | null;

  /** Raw material bought straight onto this order (purchase lines linked to it):
   *  posted purchases − their posted returns, at net cost. Part of the product's cost. */
  @Column({ type: 'decimal', precision: 18, scale: 2, default: 0, transformer: numericTransformer })
  directMaterialCost!: number;

  // ── Production result ──
  /** Total cost capitalised into the finished product = components + fee + direct material. */
  @Column({ type: 'decimal', precision: 18, scale: 2, default: 0, transformer: numericTransformer })
  totalCost!: number;

  /** Workers' wages booked on its stages, included in totalCost at production. */
  @Column({ type: 'decimal', precision: 18, scale: 2, default: 0, transformer: numericTransformer })
  laborCost!: number;

  /** Snapshot of the estimated total cost taken at production, just before the actual
   *  cost replaced it (planned components at that day's cost + fee + direct material +
   *  planned stage wages). Null for orders produced before the snapshot existed. */
  @Column({ type: 'decimal', precision: 18, scale: 2, nullable: true, transformer: numericTransformer })
  estimatedCost!: number | null;

  /** Produced units still held for the customer in the warehouse's «مصنّع لعملاء»
   *  balance (not for sale, not averaged); goes down as they are delivered / released. */
  @Column({ type: 'decimal', precision: 18, scale: 3, default: 0, transformer: numericTransformer })
  toOrderQuantity!: number;

  @Column({ type: 'uuid', nullable: true })
  journalEntryId!: string | null;

  @Column({ type: 'datetime', nullable: true })
  producedAt!: Date | null;

  // ── Bill of materials (copied from the product, editable) ──
  @OneToMany(() => ManufacturingOrderComponent, (c) => c.manufacturingOrder, { cascade: true })
  components!: ManufacturingOrderComponent[];

  // ── Source link (the sales invoice that requested this order) ──
  @Column({ type: 'varchar', length: 50, nullable: true })
  sourceType!: string | null;

  @Column({ type: 'uuid', nullable: true })
  sourceId!: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  sourceNumber!: string | null;

  /** The exact sales invoice LINE this order fulfils (for delivery back-link). */
  @Column({ type: 'uuid', nullable: true })
  salesInvoiceItemId!: string | null;

  // ── Status timestamps ──
  @Column({ type: 'datetime', nullable: true })
  startedAt!: Date | null;

  @Column({ type: 'datetime', nullable: true })
  doneAt!: Date | null;

  // ── Production stages (internal orders): the PRODUCT's progress, apart from the
  //    order status. Rows in manufacturing_order_stages; summary kept here for lists. ──
  @Column({ type: 'boolean', default: true })
  stagesStrictOrder!: boolean;

  /** The stage being worked on, else the next one waiting (null = none / all done). */
  @Column({ type: 'uuid', nullable: true })
  currentStageId!: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  currentStageName!: string | null;

  /** `in_progress` / `pending` for the current stage; `done` once every stage is done. */
  @Column({ type: 'varchar', length: 20, nullable: true })
  currentStageStatus!: string | null;

  @Column({ type: 'int', default: 0 })
  stagesDone!: number;

  @Column({ type: 'int', default: 0 })
  stagesTotal!: number;

  // ── Audit ──
  @Column({ type: 'uuid', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'uuid', nullable: true })
  updatedBy!: string | null;

  @Column({ type: 'uuid', nullable: true })
  deletedBy!: string | null;
}
