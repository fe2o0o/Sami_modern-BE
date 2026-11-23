import { ManufacturingWagePayment } from './entities/manufacturing-wage-payment.entity';
import { ManufacturingWageService } from './manufacturing-wage.service';
import { ManufacturingWageController } from './manufacturing-wage.controller';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Employee } from '../employee/entities/employee.entity';
import { CodeSettingModule } from '../code-setting/code-setting.module';
import { Department } from './entities/department.entity';
import { JobGrade } from './entities/job-grade.entity';
import { EmployeeStatusChange } from './entities/employee-status-change.entity';
import { EmployeeDocument } from './entities/employee-document.entity';
import { PayComponent } from './entities/pay-component.entity';
import { SalaryPackage, SalaryPackageLine } from './entities/salary-package.entity';
import { EmployeeAdvance, EmployeeAdvanceInstallment, EmployeeAdvanceRepayment } from './entities/employee-advance.entity';
import { EmployeeCustody, EmployeeCustodySettlement } from './entities/employee-custody.entity';
import { SequenceModule } from '../sequence/sequence.module';
import { JournalEntryModule } from '../journal-entry/journal-entry.module';
import { TreasuryModule } from '../treasury/treasury.module';
import { BankAccountModule } from '../bank-account/bank-account.module';
import { HrPostingHelper } from './hr-posting.helper';
import { AdvanceService } from './advance.service';
import { CustodyService } from './custody.service';
import { EmployeeStatementService } from './employee-statement.service';
import { HrMoneyController } from './hr-money.controller';
import { PayrollController } from './payroll.controller';
import { PayrollService } from './payroll.service';
import { PayrollLine, PayrollPayment, PayrollRun } from './entities/payroll-run.entity';
import { DepartmentService, JobGradeService } from './hr-lookup.service';
import { EmployeeHrService } from './employee-hr.service';
import { SalaryService } from './salary.service';
import { HrController } from './hr.controller';
import { EmployeeHrController } from './employee-hr.controller';

/** Mini HR — phase 1 (employee profile), 2 (salary structure), 3 (advances, custody, employee statement), 6 (monthly payroll). */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      Employee, Department, JobGrade, EmployeeStatusChange, EmployeeDocument, PayComponent, SalaryPackage, SalaryPackageLine,
      EmployeeAdvance, EmployeeAdvanceInstallment, EmployeeAdvanceRepayment, EmployeeCustody, EmployeeCustodySettlement,
      PayrollRun, PayrollLine, PayrollPayment, ManufacturingWagePayment,
    ]),
    CodeSettingModule,
    SequenceModule,
    JournalEntryModule,
    TreasuryModule,
    BankAccountModule,
  ],
  controllers: [HrController, EmployeeHrController, HrMoneyController, PayrollController, ManufacturingWageController],
  providers: [DepartmentService, JobGradeService, EmployeeHrService, SalaryService, HrPostingHelper, AdvanceService, CustodyService, EmployeeStatementService, PayrollService, ManufacturingWageService],
  exports: [EmployeeHrService, SalaryService, AdvanceService],
})
export class HrModule {}
