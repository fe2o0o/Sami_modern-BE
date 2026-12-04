import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

/**
 * The administrator's override for one notification event («إعدادات الإشعارات»).
 * No row → the catalog defaults (notification.catalog.ts) apply.
 */
@Entity('notification_rules')
export class NotificationRule {
  /** NotificationType value, e.g. `leave_request.created`. */
  @PrimaryColumn({ type: 'varchar', length: 60 })
  type!: string;

  @Column({ type: 'boolean', default: true })
  enabled!: boolean;

  /** Users holding the event's permission (from the catalog). */
  @Column({ type: 'boolean', default: true })
  notifyPermissionHolders!: boolean;

  /** The employee the event is about («بوابة الموظف»). */
  @Column({ type: 'boolean', default: false })
  notifyEmployee!: boolean;

  /** Staff recipients must see the employee's branch (or all branches). */
  @Column({ type: 'boolean', default: true })
  branchScoped!: boolean;

  /** Extra recipients: every active user of these roles. */
  @Column({ type: 'json', nullable: true })
  roleIds!: string[] | null;

  /** Extra recipients: these users. */
  @Column({ type: 'json', nullable: true })
  userIds!: string[] | null;

  @Column({ type: 'varchar', length: 36, nullable: true })
  updatedBy!: string | null;

  @UpdateDateColumn({ type: 'timestamp' })
  updatedAt!: Date;
}
