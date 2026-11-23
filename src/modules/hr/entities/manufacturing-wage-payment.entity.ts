import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../../shared/entities/base.entity';
import { numericTransformer } from '../../../shared/transformers/numeric.transformer';
import { HrCashMethod, HrMovementStatus } from '../enums/advance.enum';

/**
 * «صرف أجور تصنيع»: pays a worker what internal production stages earned him
 * (the «أجور تصنيع مستحقة» balance) from a treasury or a bank, outside payroll:
 *   DR manufacturing wages payable (employee) / CR treasury or bank.
 * Payroll takes whatever is still owed at month end, so the two never double-pay.
 */
@Entity('manufacturing_wage_payments')
export class ManufacturingWagePayment extends BaseEntity {
  @Column({ type: 'varchar', length: 50, nullable: true, unique: true })
  paymentNumber!: string | null;

  @Index()
  @Column({ type: 'uuid' })
  employeeId!: string;

  @Column({ type: 'varchar', length: 150, nullable: true })
  employeeName!: string | null;

  @Index()
  @Column({ type: 'uuid', nullable: true })
  branchId!: string | null;

  @Column({ type: 'date' })
  paymentDate!: string;

  @Column({ type: 'decimal', precision: 18, scale: 2, default: 0, transformer: numericTransformer })
  amount!: number;

  @Column({ type: 'varchar', length: 20 })
  method!: HrCashMethod;

  @Column({ type: 'uuid', nullable: true })
  treasuryId!: string | null;

  @Column({ type: 'uuid', nullable: true })
  bankAccountId!: string | null;

  /** Treasury / bank name at the time (for lists). */
  @Column({ type: 'varchar', length: 200, nullable: true })
  paidFromName!: string | null;

  @Column({ type: 'text', nullable: true })
  notes!: string | null;

  @Column({ type: 'varchar', length: 20, default: HrMovementStatus.POSTED })
  status!: HrMovementStatus;

  @Column({ type: 'uuid', nullable: true })
  journalEntryId!: string | null;

  @Column({ type: 'uuid', nullable: true })
  reversalJournalEntryId!: string | null;

  @Column({ type: 'text', nullable: true })
  reversalReason!: string | null;

  @Column({ type: 'datetime', nullable: true })
  reversedAt!: Date | null;

  @Column({ type: 'uuid', nullable: true })
  createdBy!: string | null;
}
