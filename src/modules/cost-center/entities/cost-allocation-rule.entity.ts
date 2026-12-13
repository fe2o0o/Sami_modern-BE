import { Column, Entity, JoinColumn, ManyToOne, OneToMany } from 'typeorm';
import { BaseEntity } from '../../../shared/entities/base.entity';

/**
 * «مفتاح توزيع»: the expenses booked on a source center (e.g. «خدمات مساندة»)
 * are moved each period to the target centers by fixed percentages, on the
 * SAME accounts — the income statement does not change, only who carries it.
 * `accountId` limits the rule to one expense account; without it the rule takes
 * every expense account of the source that no other rule of the source names.
 */
@Entity('cost_allocation_rules')
export class CostAllocationRule extends BaseEntity {
  @Column({ type: 'varchar', length: 255 })
  name!: string;

  @Column({ type: 'uuid' })
  sourceCostCenterId!: string;

  @Column({ type: 'uuid', nullable: true })
  accountId!: string | null;

  @Column({ type: 'boolean', default: true })
  isActive!: boolean;

  @Column({ type: 'text', nullable: true })
  notes!: string | null;

  @OneToMany(() => CostAllocationRuleTarget, (t) => t.rule, {
    cascade: true,
  })
  targets!: CostAllocationRuleTarget[];

  @Column({ type: 'uuid', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'uuid', nullable: true })
  updatedBy!: string | null;

  @Column({ type: 'uuid', nullable: true })
  deletedBy!: string | null;
}

/** One receiving center of a rule and its share (%). */
@Entity('cost_allocation_rule_targets')
export class CostAllocationRuleTarget extends BaseEntity {
  @ManyToOne(() => CostAllocationRule, (r) => r.targets, {
    onDelete: 'CASCADE',
  })
  @JoinColumn({ name: 'rule_id' })
  rule!: CostAllocationRule;

  @Column({ type: 'uuid' })
  ruleId!: string;

  @Column({ type: 'uuid' })
  costCenterId!: string;

  @Column({ type: 'decimal', precision: 9, scale: 4 })
  percent!: string;
}
