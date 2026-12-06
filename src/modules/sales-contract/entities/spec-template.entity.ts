import { Column, Entity, Index, OneToMany } from 'typeorm';
import { BaseEntity } from '../../../shared/entities/base.entity';
import { SpecTemplateField } from './spec-template-field.entity';

/**
 * A product specification template (wardrobe, kitchen, sofa…): the fields a
 * contract item asks for. Optional default for a product category (and its
 * sub-categories). Managed by `contracts.manage_templates`.
 */
@Entity('spec_templates')
export class SpecTemplate extends BaseEntity {
  @Column({ type: 'varchar', length: 150 })
  nameAr!: string;

  @Column({ type: 'varchar', length: 150, nullable: true })
  nameEn!: string | null;

  @Column({ type: 'text', nullable: true })
  description!: string | null;

  @Index()
  @Column({ type: 'uuid', nullable: true })
  categoryId!: string | null;

  /** Used when no template matches the product's category. */
  @Column({ type: 'boolean', default: false })
  isDefault!: boolean;

  @Column({ type: 'boolean', default: true })
  isActive!: boolean;

  @OneToMany(() => SpecTemplateField, (f) => f.template, { cascade: true })
  fields!: SpecTemplateField[];

  @Column({ type: 'uuid', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'uuid', nullable: true })
  updatedBy!: string | null;
}
