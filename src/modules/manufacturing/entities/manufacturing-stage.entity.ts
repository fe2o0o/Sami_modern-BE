import { Column, Entity } from 'typeorm';
import { BaseEntity } from '../../../shared/entities/base.entity';
import { numericTransformer } from '../../../shared/transformers/numeric.transformer';

/**
 * A production stage of the in-house workshop (تقطيع، نجارة، تنجيد، دهان …) —
 * defined once, then picked in order on each manufactured product (its route)
 * and tracked on every internal manufacturing order.
 */
@Entity('manufacturing_stages')
export class ManufacturingStage extends BaseEntity {
  @Column({ type: 'varchar', length: 100 })
  name!: string;

  @Column({ type: 'varchar', length: 100, nullable: true })
  nameEn!: string | null;

  /** Default position when picking stages (lower first). */
  @Column({ type: 'int', default: 0 })
  sortOrder!: number;

  /** Typical working days — the default «expected days» on a product's route. */
  @Column({ type: 'int', nullable: true })
  defaultDays!: number | null;

  /** Default worker wage per produced unit for this stage — prefilled on a product's
   *  route (where it can be changed) and used for the estimated cost. */
  @Column({ type: 'decimal', precision: 18, scale: 2, nullable: true, transformer: numericTransformer })
  defaultUnitWage!: number | null;

  @Column({ type: 'boolean', default: true })
  isActive!: boolean;

  /** Cost center (workshop) the workers' wages of this stage are tagged with. */
  @Column({ type: 'varchar', length: 36, nullable: true })
  costCenterId!: string | null;
}
