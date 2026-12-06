import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../../shared/entities/base.entity';
import { SpecFieldType } from '../sales-contract.enum';
import { SpecTemplate } from './spec-template.entity';

/** One field of a specification template. */
@Entity('spec_template_fields')
export class SpecTemplateField extends BaseEntity {
  @ManyToOne(() => SpecTemplate, (t) => t.fields, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'template_id' })
  template!: SpecTemplate;

  @Index()
  @Column({ type: 'uuid' })
  templateId!: string;

  /** Stable key of the value (e.g. `dimensions`). */
  @Column({ type: 'varchar', length: 60 })
  fieldKey!: string;

  @Column({ type: 'varchar', length: 150 })
  labelAr!: string;

  @Column({ type: 'varchar', length: 150, nullable: true })
  labelEn!: string | null;

  @Column({ type: 'varchar', length: 20, default: SpecFieldType.TEXT })
  fieldType!: SpecFieldType;

  @Column({ type: 'boolean', default: false })
  required!: boolean;

  /** select / multiselect: [{ value, labelAr, labelEn }]. */
  @Column({ type: 'json', nullable: true })
  options!: { value: string; labelAr: string; labelEn?: string | null }[] | null;

  @Column({ type: 'varchar', length: 30, nullable: true })
  unit!: string | null;

  @Column({ type: 'int', default: 0 })
  sortOrder!: number;

  /** { min, max, maxLength, pattern }. */
  @Column({ type: 'json', nullable: true })
  validation!: { min?: number; max?: number; maxLength?: number; pattern?: string } | null;
}
