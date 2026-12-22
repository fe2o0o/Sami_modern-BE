import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CostCenter } from './entities/cost-center.entity';
import { CostCenterService } from './cost-center.service';
import { CostCenterController } from './cost-center.controller';
import { CostCenterMappingService } from './cost-center-mapping.service';
import { CostCenterReportService } from './cost-center-report.service';
import { CostCenterReportController } from './cost-center-report.controller';
import { FiscalYear } from '../fiscal-year/entities/fiscal-year.entity';
import { AccountingPeriod } from '../accounting-period/entities/accounting-period.entity';
import { JournalEntryModule } from '../journal-entry/journal-entry.module';
import {
  CostAllocationRule,
  CostAllocationRuleTarget,
} from './entities/cost-allocation-rule.entity';
import { CostAllocationRun } from './entities/cost-allocation-run.entity';
import { CostAllocationService } from './cost-allocation.service';
import { CostAllocationController } from './cost-allocation.controller';
import { CostCenterDashboardService } from './cost-center-dashboard.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      CostCenter,
      FiscalYear,
      AccountingPeriod,
      CostAllocationRule,
      CostAllocationRuleTarget,
      CostAllocationRun,
    ]),
    JournalEntryModule,
  ],
  controllers: [
    CostCenterReportController,
    CostAllocationController,
    CostCenterController,
  ],
  providers: [
    CostCenterService,
    CostCenterMappingService,
    CostCenterReportService,
    CostAllocationService,
    CostCenterDashboardService,
  ],
  exports: [CostCenterService, TypeOrmModule],
})
export class CostCenterModule {}
