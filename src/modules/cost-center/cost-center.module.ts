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

@Module({
  imports: [
    TypeOrmModule.forFeature([CostCenter, FiscalYear, AccountingPeriod]),
  ],
  controllers: [CostCenterReportController, CostCenterController],
  providers: [
    CostCenterService,
    CostCenterMappingService,
    CostCenterReportService,
  ],
  exports: [CostCenterService, TypeOrmModule],
})
export class CostCenterModule {}
