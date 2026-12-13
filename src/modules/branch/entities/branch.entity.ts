import { Column, Entity, JoinColumn, ManyToOne, OneToMany } from 'typeorm';
import { BaseEntity } from '../../../shared/entities/base.entity';
import { Company } from '../../company/entities/company.entity';
import { Warehouse } from '../../warehouse/entities/warehouse.entity';
import { Employee } from '../../employee/entities/employee.entity';

@Entity('branches')
export class Branch extends BaseEntity {
  @Column({ type: 'varchar', length: 50, unique: true })
  code!: string;

  @Column({ type: 'varchar', length: 255 })
  name!: string;

  /** Display snapshot of the manager's name (kept in sync with `managerEmployee`). */
  @Column({ type: 'varchar', length: 255, nullable: true })
  managerName!: string | null;

  /** Manager = an employee (links branches/warehouses to HR). */
  @ManyToOne(() => Employee, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'manager_employee_id' })
  managerEmployee!: Employee | null;

  @Column({ type: 'varchar', length: 36, nullable: true })
  managerEmployeeId!: string | null;

  /** Sales cost center (showroom) — revenue, discounts, returns and cost of sales of the branch. */
  @Column({ type: 'varchar', length: 36, nullable: true })
  salesCostCenterId!: string | null;

  @Column({ type: 'varchar', length: 30, nullable: true })
  phone!: string | null;

  @Column({ type: 'varchar', length: 30, nullable: true })
  mobile!: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  email!: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  country!: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  city!: string | null;

  @Column({ type: 'text', nullable: true })
  address!: string | null;

  @Column({ type: 'decimal', precision: 10, scale: 7, nullable: true })
  latitude!: number | null;

  @Column({ type: 'decimal', precision: 10, scale: 7, nullable: true })
  longitude!: number | null;

  /** Attendance geofence: check-ins count within this many metres of the branch. */
  @Column({ type: 'int', default: 100 })
  attendanceRadiusM!: number;

  /**
   * Branch network check for app check-ins: off · flag (accept, mark suspicious
   * when not on the branch network) · require (refuse when not on it).
   */
  @Column({ type: 'varchar', length: 10, default: 'off' })
  attendanceNetworkMode!: string;

  /** Public IPs / CIDR ranges of the branch internet line(s). */
  @Column({ type: 'json', nullable: true })
  attendanceNetworks!: string[] | null;

  @Column({ type: 'boolean', default: false })
  isMain!: boolean;

  @Column({ type: 'boolean', default: true })
  isActive!: boolean;

  @Column({ type: 'text', nullable: true })
  notes!: string | null;

  // =========================
  // RELATIONS
  // =========================
  @ManyToOne(() => Company, (company) => company.branches, {
    onDelete: 'CASCADE',
  })
  @JoinColumn({ name: 'company_id' })
  company!: Company;

  @Column({ type: 'uuid' })
  companyId!: string;

  @OneToMany(() => Warehouse, (warehouse) => warehouse.branch)
  warehouses!: Warehouse[];
}
