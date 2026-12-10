import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../../shared/entities/base.entity';

/** An employee who counts a sheet (portal; also the ERP when linked to a user). */
@Entity('stock_audit_assignees')
@Index(['sheetId', 'employeeId'], { unique: true })
export class StockAuditAssignee extends BaseEntity {
  @Column({ type: 'uuid' })
  sheetId!: string;

  @Index()
  @Column({ type: 'uuid' })
  employeeId!: string;

  @Column({ type: 'uuid', nullable: true })
  assignedBy!: string | null;
}
