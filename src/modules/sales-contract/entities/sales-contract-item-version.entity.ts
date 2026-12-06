import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../../shared/entities/base.entity';
import { SpecVersionStatus } from '../sales-contract.enum';
import type { SpecFieldDef } from '../spec-values.util';

/**
 * A contract item's specification. The template's fields are snapshotted with
 * the values, so later template edits never change it. Draft versions are
 * edited in place; approved ones are immutable (changes → a new version).
 */
@Entity('sales_contract_item_versions')
export class SalesContractItemVersion extends BaseEntity {
  @Index()
  @Column({ type: 'uuid' })
  contractItemId!: string;

  @Column({ type: 'int', default: 1 })
  versionNo!: number;

  @Column({ type: 'varchar', length: 20, default: SpecVersionStatus.DRAFT })
  status!: SpecVersionStatus;

  @Column({ type: 'uuid', nullable: true })
  templateId!: string | null;

  @Column({ type: 'varchar', length: 150, nullable: true })
  templateName!: string | null;

  @Column({ type: 'json' })
  fields!: SpecFieldDef[];

  @Column({ type: 'json' })
  values!: Record<string, unknown>;

  @Column({ type: 'datetime', nullable: true })
  approvedAt!: Date | null;

  @Column({ type: 'uuid', nullable: true })
  approvedBy!: string | null;

  @Column({ type: 'uuid', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'uuid', nullable: true })
  updatedBy!: string | null;
}
