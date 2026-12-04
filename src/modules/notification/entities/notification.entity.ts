import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';
import { NotificationSeverity } from '../notification.enum';

/**
 * One in-app notification for ONE recipient — an ERP user (`userId`) or an
 * employee of «بوابة الموظف» (`employeeId`); exactly one of the two is set.
 * A fan-out row per recipient, so read state is per recipient. Lean table — no soft delete / versioning; old read
 * rows are purged by NotificationService.
 *
 * `title` / `body` are Arabic source text with optional `{placeholders}` filled
 * from `params` — the FE translates them with `tr(text, params)` like any
 * other UI string, so the row stays language-neutral.
 */
@Entity('notifications')
@Index('IDX_notifications_user_read', ['userId', 'readAt'])
@Index('UQ_notifications_user_dedupe', ['userId', 'dedupeKey'], {
  unique: true,
})
@Index('IDX_notifications_employee_read', ['employeeId', 'readAt'])
@Index('UQ_notifications_employee_dedupe', ['employeeId', 'dedupeKey'], {
  unique: true,
})
export class Notification {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  /** Recipient ERP user (users.id) — null for an employee-portal notification. */
  @Column({ type: 'varchar', length: 36, nullable: true })
  userId!: string | null;

  /** Recipient employee (employees.id) — «بوابة الموظف»; null for an ERP user. */
  @Column({ type: 'varchar', length: 36, nullable: true })
  employeeId!: string | null;

  /** NotificationType value, e.g. `leave_request.created`. */
  @Column({ type: 'varchar', length: 60 })
  type!: string;

  @Column({ type: 'varchar', length: 20, default: NotificationSeverity.INFO })
  severity!: NotificationSeverity;

  @Column({ type: 'varchar', length: 255 })
  title!: string;

  @Column({ type: 'text', nullable: true })
  body!: string | null;

  /** Values for the `{placeholders}` in title/body. */
  @Column({ type: 'json', nullable: true })
  params!: Record<string, string | number> | null;

  /** FE route to open on click, e.g. `/app/hr/leaves`. */
  @Column({ type: 'varchar', length: 500, nullable: true })
  link!: string | null;

  /** The record the notification is about (optional). */
  @Column({ type: 'varchar', length: 60, nullable: true })
  entityType!: string | null;

  @Column({ type: 'varchar', length: 36, nullable: true })
  entityId!: string | null;

  @Column({ type: 'varchar', length: 36, nullable: true })
  branchId!: string | null;

  /** Who caused it (null = system / employee portal / scheduled job). */
  @Column({ type: 'varchar', length: 36, nullable: true })
  actorUserId!: string | null;

  /**
   * Idempotency key for scheduled checks (e.g. `contract_end:<empId>:2026-12`):
   * the same key is never delivered twice to the same user. NULL = no dedupe.
   */
  @Column({ type: 'varchar', length: 150, nullable: true })
  dedupeKey!: string | null;

  @Column({ type: 'datetime', nullable: true })
  readAt!: Date | null;

  @Index('IDX_notifications_created')
  @CreateDateColumn({ type: 'timestamp' })
  createdAt!: Date;
}
