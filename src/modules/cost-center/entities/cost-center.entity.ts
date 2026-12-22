import {
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  OneToMany,
} from 'typeorm';
import { BaseEntity } from '../../../shared/entities/base.entity';
import { CostCenterType } from '../enums/cost-center.enum';

/**
 * A cost center: WHO spent or earned an amount (a workshop, a showroom, the
 * stores…), as opposed to the account, which says WHAT it was. It is a tag on
 * journal lines (`journal_entry_lines.cost_center_id`) — amounts and accounts
 * never change because of it. Tree like the chart of accounts: header centers
 * only group, journal lines are tagged with a non-header (leaf) center.
 */
@Entity('cost_centers')
export class CostCenter extends BaseEntity {
  @Index('IDX_cost_centers_code', { unique: true })
  @Column({ type: 'varchar', length: 50 })
  code!: string;

  @Column({ type: 'varchar', length: 255 })
  name!: string;

  @Column({ type: 'varchar', length: 255, nullable: true })
  nameEn!: string | null;

  @Column({ type: 'varchar', length: 20, default: CostCenterType.ADMIN })
  type!: CostCenterType;

  /** 1 for roots, parent.level + 1 otherwise. Maintained by the service. */
  @Column({ type: 'int', default: 1 })
  level!: number;

  /** Header centers group others and cannot be put on a journal line. */
  @Column({ type: 'boolean', default: false })
  isHeader!: boolean;

  @Column({ type: 'boolean', default: true })
  isActive!: boolean;

  @Column({ type: 'text', nullable: true })
  notes!: string | null;

  @ManyToOne(() => CostCenter, (c) => c.children, {
    nullable: true,
    onDelete: 'RESTRICT',
  })
  @JoinColumn({ name: 'parent_id' })
  parent!: CostCenter | null;

  @Column({ type: 'uuid', nullable: true })
  parentId!: string | null;

  @OneToMany(() => CostCenter, (c) => c.parent)
  children!: CostCenter[];

  @Column({ type: 'uuid', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'uuid', nullable: true })
  updatedBy!: string | null;

  @Column({ type: 'uuid', nullable: true })
  deletedBy!: string | null;
}
