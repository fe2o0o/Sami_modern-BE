import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { BranchScope, applyBranchScope, isWithinBranchScope } from '../../common/utils/branch-scope.util';
import { businessToday } from '../../common/utils/business-date.util';
import { Employee } from '../employee/entities/employee.entity';
import { JournalEntryLine } from '../journal-entry/entities/journal-entry-line.entity';
import { JournalEntryService } from '../journal-entry/journal-entry.service';
import { JournalSourceType } from '../journal-entry/enums/journal-entry.enum';
import { ManufacturingOrderStage } from '../manufacturing/entities/manufacturing-order-stage.entity';
import { ManufacturingOrderStageWorker } from '../manufacturing/entities/manufacturing-order-stage-worker.entity';
import { ManufacturingOrder } from '../manufacturing/entities/manufacturing-order.entity';
import { SequenceService } from '../sequence/sequence.service';
import { HrMovementStatus } from './enums/advance.enum';
import { HrPostingHelper } from './hr-posting.helper';
import { ManufacturingWagePayment } from './entities/manufacturing-wage-payment.entity';
import { PayManufacturingWagesDto } from './dto/manufacturing-wage.dto';

const round2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;

/**
 * Workers' manufacturing wages (أجور التصنيع): what internal production stages
 * earned each employee (credited to «أجور تصنيع مستحقة» when a stage is finished),
 * what was paid out (here or through payroll) and what is still owed.
 */
@Injectable()
export class ManufacturingWageService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly journals: JournalEntryService,
    private readonly sequences: SequenceService,
    private readonly posting: HrPostingHelper,
  ) {}

  private async account(manager: EntityManager): Promise<string> {
    const { settings } = await this.posting.accounts(manager);
    if (!settings.manufacturingWagesPayableAccountId) {
      throw new BadRequestException('حساب أجور التصنيع المستحقة للعمال غير محدد في إعدادات المحاسبة');
    }
    return settings.manufacturingWagesPayableAccountId;
  }

  /** Owed to the employee (credit balance) on the wages-payable account, up to `asOf` when given. */
  async owed(employeeId: string, manager: EntityManager, asOf?: string): Promise<number> {
    const { settings } = await this.posting.accounts(manager);
    if (!settings.manufacturingWagesPayableAccountId) return 0;
    const qb = manager
      .getRepository(JournalEntryLine)
      .createQueryBuilder('l')
      .innerJoin('l.journalEntry', 'je')
      .select('COALESCE(SUM(l.credit - l.debit), 0)', 'v')
      .where('je.isPosted = 1')
      .andWhere('l.employeeId = :e', { e: employeeId })
      .andWhere('l.accountId = :a', { a: settings.manufacturingWagesPayableAccountId });
    if (asOf) qb.andWhere('je.entryDate <= :d', { d: asOf });
    const r = await qb.getRawOne<{ v: string }>();
    return round2(Number(r?.v) || 0);
  }

  /** Every employee with wages on the account: earned, paid, owed. */
  async balances() {
    const { settings } = await this.posting.accounts(this.dataSource.manager);
    if (!settings.manufacturingWagesPayableAccountId) return { configured: false, rows: [], totalOwed: 0 };
    const rows = await this.dataSource
      .getRepository(JournalEntryLine)
      .createQueryBuilder('l')
      .innerJoin('l.journalEntry', 'je')
      .innerJoin(Employee, 'e', 'e.id = l.employeeId')
      .select('l.employeeId', 'employeeId')
      .addSelect('e.name', 'employeeName')
      .addSelect('e.code', 'employeeCode')
      .addSelect('COALESCE(SUM(l.credit), 0)', 'credit')
      .addSelect('COALESCE(SUM(l.debit), 0)', 'debit')
      .where('je.isPosted = 1')
      .andWhere('l.accountId = :a', { a: settings.manufacturingWagesPayableAccountId })
      .groupBy('l.employeeId')
      .addGroupBy('e.name')
      .addGroupBy('e.code')
      .orderBy('e.name', 'ASC')
      .getRawMany<{ employeeId: string; employeeName: string; employeeCode: string; credit: string; debit: string }>();
    const out = rows.map((r) => ({
      employeeId: r.employeeId,
      employeeName: r.employeeName,
      employeeCode: r.employeeCode,
      // credits net of their own reversals are «earned»; debits are payments (here / payroll).
      earned: round2(Number(r.credit) || 0),
      paid: round2(Number(r.debit) || 0),
      owed: round2((Number(r.credit) || 0) - (Number(r.debit) || 0)),
    }));
    return { configured: true, rows: out, totalOwed: round2(out.reduce((s, r) => s + r.owed, 0)) };
  }

  /** One employee: owed now, the stages that earned it, and the wage payments. */
  async employee(employeeId: string) {
    const employee = await this.dataSource.getRepository(Employee).findOne({ where: { id: employeeId } });
    if (!employee) throw new NotFoundException('لم يتم العثور على الموظف');
    const owed = await this.owed(employeeId, this.dataSource.manager);
    // A stage may have several workers: this employee's own rate and booked share.
    const stages = await this.dataSource
      .getRepository(ManufacturingOrderStageWorker)
      .createQueryBuilder('w')
      .innerJoin(ManufacturingOrderStage, 's', 's.id = w.orderStageId')
      .innerJoin(ManufacturingOrder, 'o', 'o.id = s.manufacturingOrderId')
      .select([
        's.id AS id',
        's.stageName AS stageName',
        'w.unitWage AS unitWage',
        'w.wageAmount AS wageAmount',
        's.completedAt AS completedAt',
        'o.id AS orderId',
        'o.orderNumber AS orderNumber',
        'o.productName AS productName',
        'o.quantity AS quantity',
      ])
      .where('w.employeeId = :e', { e: employeeId })
      .andWhere('s.wageJournalEntryId IS NOT NULL')
      .orderBy('s.completedAt', 'DESC')
      .limit(200)
      .getRawMany();
    const payments = await this.dataSource.getRepository(ManufacturingWagePayment).find({ where: { employeeId }, order: { paymentDate: 'DESC', createdAt: 'DESC' } });
    return {
      employeeId,
      employeeName: employee.name,
      owed,
      stages: stages.map((s) => ({ ...s, unitWage: Number(s.unitWage) || 0, wageAmount: Number(s.wageAmount) || 0, quantity: Number(s.quantity) || 0 })),
      payments,
    };
  }

  async listPayments(scope: BranchScope, employeeId?: string) {
    const qb = this.dataSource.getRepository(ManufacturingWagePayment).createQueryBuilder('p');
    applyBranchScope(qb, 'p.branchId', scope);
    if (employeeId) qb.andWhere('p.employeeId = :e', { e: employeeId });
    return qb.orderBy('p.paymentDate', 'DESC').addOrderBy('p.createdAt', 'DESC').take(500).getMany();
  }

  /** Pay (part of) what an employee is owed: DR wages payable (employee) / CR treasury or bank. */
  async pay(dto: PayManufacturingWagesDto, actorId: string | undefined, scope: BranchScope) {
    return this.dataSource.transaction(async (manager) => {
      const employee = await manager.getRepository(Employee).findOne({ where: { id: dto.employeeId } });
      if (!employee) throw new NotFoundException('لم يتم العثور على الموظف');
      const acc = await this.account(manager);
      const amount = round2(dto.amount);
      const owed = await this.owed(employee.id, manager);
      if (amount > owed + 0.009) {
        throw new BadRequestException(`المستحق للعامل «${employee.name}» من أجور التصنيع ${owed} فقط — لا يمكن صرف ${amount}`);
      }
      const leg = await this.posting.cashLeg(dto.cash, manager);
      const branchId = leg.branchId ?? employee.payrollBranchId ?? null;
      if (!isWithinBranchScope(branchId, scope)) throw new BadRequestException('لا تملك صلاحية على فرع الخزينة المختارة');
      const date = dto.paymentDate;
      const { fiscalYear, period } = await this.posting.context(date, manager);
      const number = await this.sequences.nextDocumentNumber('MW', fiscalYear, manager);
      const repo = manager.getRepository(ManufacturingWagePayment);
      const payment = await repo.save(
        repo.create({
          paymentNumber: number,
          employeeId: employee.id,
          employeeName: employee.name,
          branchId,
          paymentDate: date,
          amount,
          method: dto.cash.method,
          treasuryId: dto.cash.treasuryId ?? null,
          bankAccountId: dto.cash.bankAccountId ?? null,
          paidFromName: leg.label,
          notes: dto.notes?.trim() || null,
          status: HrMovementStatus.POSTED,
          createdBy: actorId ?? null,
        }),
      );
      const description = `صرف أجور تصنيع ${number} — ${employee.name}${payment.notes ? ' — ' + payment.notes : ''}`;
      const je = await this.journals.createSystemJournalEntry(
        {
          sourceType: JournalSourceType.MANUFACTURING_WAGE_PAYMENT,
          sourceId: payment.id,
          sourceNumber: number,
          entryDate: date,
          fiscalYearId: fiscalYear.id,
          accountingPeriodId: period.id,
          branchId,
          description,
          lines: [
            { accountId: acc, debit: amount, credit: 0, employeeId: employee.id, description: `أجور تصنيع مصروفة — ${employee.name}` },
            { accountId: leg.accountId, debit: 0, credit: amount, description: `${description} — من ${leg.label}` },
          ],
          actorId: actorId ?? null,
        },
        manager,
      );
      await this.posting.recordCash(
        dto.cash,
        { date, moneyIn: false, amount, sourceType: JournalSourceType.MANUFACTURING_WAGE_PAYMENT, sourceId: payment.id, sourceNumber: number, journalEntryId: je.id, description, actorId },
        manager,
      );
      payment.journalEntryId = je.id;
      return repo.save(payment);
    });
  }

  async reverse(id: string, input: { reason: string; date?: string }, actorId: string | undefined, scope: BranchScope) {
    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(ManufacturingWagePayment);
      const payment = await repo.findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
      if (!payment || !isWithinBranchScope(payment.branchId, scope)) throw new NotFoundException('لم يتم العثور على سند صرف الأجور');
      if (payment.status !== HrMovementStatus.POSTED || !payment.journalEntryId) throw new BadRequestException('سند صرف الأجور معكوس بالفعل');
      const date = input.date ?? businessToday();
      const reason = input.reason.trim();
      const description = `عكس صرف أجور تصنيع ${payment.paymentNumber ?? ''} — ${payment.employeeName ?? ''} — ${reason}`;
      const reversal = await this.posting.reverseEntry(
        payment.journalEntryId,
        { date, reason, sourceType: JournalSourceType.MANUFACTURING_WAGE_PAYMENT, sourceId: payment.id, sourceNumber: payment.paymentNumber, description, actorId },
        manager,
      );
      await this.posting.recordCash(
        { method: payment.method, treasuryId: payment.treasuryId, bankAccountId: payment.bankAccountId },
        { date, moneyIn: true, reversal: true, amount: Number(payment.amount), sourceType: JournalSourceType.MANUFACTURING_WAGE_PAYMENT, sourceId: payment.id, sourceNumber: payment.paymentNumber, journalEntryId: reversal.id, description, actorId },
        manager,
      );
      payment.status = HrMovementStatus.REVERSED;
      payment.reversalJournalEntryId = reversal.id;
      payment.reversalReason = reason;
      payment.reversedAt = new Date();
      return repo.save(payment);
    });
  }
}
