import { Module } from '@nestjs/common';
import { FinancialCenterModule } from '../financial-center/financial-center.module';
import { ManufacturingModule } from '../manufacturing/manufacturing.module';
import { ManufacturingDashboardController } from './manufacturing-dashboard.controller';
import { ManufacturingDashboardService } from './manufacturing-dashboard.service';

/** Manufacturing dashboard (read-only). Reuses the Financial Center's windows and the manufacturing cost estimate. */
@Module({
  imports: [FinancialCenterModule, ManufacturingModule],
  controllers: [ManufacturingDashboardController],
  providers: [ManufacturingDashboardService],
})
export class ManufacturingDashboardModule {}
