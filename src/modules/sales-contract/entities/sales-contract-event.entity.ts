import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../../shared/entities/base.entity';

/** Append-only history of a contract: who did what, when (audit trail). */
@Entity('sales_contract_events')
export class SalesContractEvent extends BaseEntity {
  @Index()
  @Column({ type: 'uuid' })
  contractId!: string;

  @Column({ type: 'varchar', length: 40 })
  action!: string;

  @Column({ type: 'varchar', length: 30, nullable: true })
  fromStatus!: string | null;

  @Column({ type: 'varchar', length: 30, nullable: true })
  toStatus!: string | null;

  @Column({ type: 'text', nullable: true })
  note!: string | null;

  @Column({ type: 'uuid', nullable: true })
  userId!: string | null;
}
