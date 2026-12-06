import { Module } from '@nestjs/common';
import { AttendanceModule } from '../attendance/attendance.module';
import { FinancialCenterModule } from '../financial-center/financial-center.module';
import { HrDashboardController } from './hr-dashboard.controller';
import { HrDashboardService } from './hr-dashboard.service';
import { HrAttendanceDashboardService } from './hr-attendance-dashboard.service';
import { HrPayrollDashboardService } from './hr-payroll-dashboard.service';

/** HR dashboard (read-only). Reuses the Financial Center's windows and the attendance day calculator. */
@Module({
  imports: [FinancialCenterModule, AttendanceModule],
  controllers: [HrDashboardController],
  providers: [
    HrDashboardService,
    HrAttendanceDashboardService,
    HrPayrollDashboardService,
  ],
})
export class HrDashboardModule {}
