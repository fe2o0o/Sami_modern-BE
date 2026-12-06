import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../../shared/entities/base.entity';
import { numericTransformer } from '../../../shared/transformers/numeric.transformer';
import { SalesContract } from './sales-contract.entity';
import { ContractDesignMode } from '../sales-contract.enum';

export interface ContractProductImage {
  id: string;
  url: string;
  originalName: string | null;
  isPrimary: boolean;
}

/**
 * One contracted product line: a quantity of ONE invoice line, with its own
 * specification (versions in sales_contract_item_versions) — never shared
 * between invoice lines. Prices are snapshots for display only.
 */
@Entity('sales_contract_items')
export class SalesContractItem extends BaseEntity {
  @ManyToOne(() => SalesContract, (c) => c.items, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'contract_id' })
  contract!: SalesContract;

  @Index()
  @Column({ type: 'uuid' })
  contractId!: string;

  @Column({ type: 'int', default: 1 })
  lineNumber!: number;

  /** The original invoice line (preserved reference). */
  @Index()
  @Column({ type: 'uuid' })
  salesInvoiceItemId!: string;

  @Column({ type: 'uuid' })
  productId!: string;

  /** Invoice line type snapshot: stock | manufacturing (services are never contracted). */
  @Column({ type: 'varchar', length: 20, default: 'manufacturing' })
  lineType!: string;

  /** standard = the product as in its images · custom = customised design (sketch). */
  @Column({ type: 'varchar', length: 20, default: ContractDesignMode.STANDARD })
  designMode!: ContractDesignMode;

  /** The product's images at contract time (public product image URLs). */
  @Column({ type: 'json', nullable: true })
  productImages!: ContractProductImage[] | null;

  /** Which of those images the customer approved for this item (standard design). */
  @Column({ type: 'json', nullable: true })
  selectedImageIds!: string[] | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  productCode!: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  productName!: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  unitName!: string | null;

  /** Description printed on the contract (defaults to the product name). */
  @Column({ type: 'text', nullable: true })
  description!: string | null;

  @Column({ type: 'decimal', precision: 18, scale: 3, default: 0, transformer: numericTransformer })
  quantity!: number;

  /** Invoice unit price (before discount) at contract time. */
  @Column({ type: 'decimal', precision: 18, scale: 2, default: 0, transformer: numericTransformer })
  unitPrice!: number;

  /** The invoice line's net before tax, prorated to the contracted quantity. */
  @Column({ type: 'decimal', precision: 18, scale: 2, default: 0, transformer: numericTransformer })
  lineNet!: number;

  @Column({ type: 'uuid', nullable: true })
  templateId!: string | null;

  /** The editable specification version (draft). */
  @Column({ type: 'uuid', nullable: true })
  currentVersionId!: string | null;

  /** The approved (immutable) specification version — set on confirmation. */
  @Column({ type: 'uuid', nullable: true })
  approvedVersionId!: string | null;
}
