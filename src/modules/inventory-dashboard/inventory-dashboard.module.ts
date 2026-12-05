import { Module } from '@nestjs/common';
import { FinancialCenterModule } from '../financial-center/financial-center.module';
import { InventoryDashboardController } from './inventory-dashboard.controller';
import { InventoryDashboardService } from './inventory-dashboard.service';

/** Inventory dashboard (read-only). Reuses the Financial Center's period and comparison windows. */
@Module({
  imports: [FinancialCenterModule],
  controllers: [InventoryDashboardController],
  providers: [InventoryDashboardService],
})
export class InventoryDashboardModule {}
