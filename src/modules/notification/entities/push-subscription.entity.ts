import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/**
 * One browser/device that accepted Web Push — for an ERP user OR a portal
 * employee. The endpoint is unique per browser; re-subscribing moves it to the
 * current owner. Removed when the push service answers 404/410 (expired).
 */
@Entity('push_subscriptions')
@Index('UQ_push_subscriptions_endpoint', ['endpointHash'], { unique: true })
@Index('IDX_push_subscriptions_user', ['userId'])
@Index('IDX_push_subscriptions_employee', ['employeeId'])
export class PushSubscription {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar', length: 36, nullable: true })
  userId!: string | null;

  @Column({ type: 'varchar', length: 36, nullable: true })
  employeeId!: string | null;

  @Column({ type: 'text' })
  endpoint!: string;

  /** sha256(endpoint) — endpoints are long, so the unique key is on the hash. */
  @Column({ type: 'char', length: 64 })
  endpointHash!: string;

  @Column({ type: 'varchar', length: 120 })
  p256dh!: string;

  @Column({ type: 'varchar', length: 60 })
  auth!: string;

  @Column({ type: 'varchar', length: 200, nullable: true })
  userAgent!: string | null;

  /** «لا تزعجني» on that device: no push until then. */
  @Column({ type: 'timestamp', nullable: true })
  mutedUntil!: Date | null;

  @Column({ type: 'int', default: 0 })
  failures!: number;

  @Column({ type: 'timestamp', nullable: true })
  lastSuccessAt!: Date | null;

  @CreateDateColumn({ type: 'timestamp' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamp' })
  updatedAt!: Date;
}
