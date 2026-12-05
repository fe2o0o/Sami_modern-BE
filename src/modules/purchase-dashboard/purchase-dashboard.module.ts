import { Module } from '@nestjs/common';
import { FinancialCenterModule } from '../financial-center/financial-center.module';
import { PurchaseDashboardController } from './purchase-dashboard.controller';
import { PurchaseDashboardService } from './purchase-dashboard.service';
import { PurchaseItemsService } from './purchase-items.service';

/** Purchase dashboard (read-only). Reuses the Financial Center's windows and supplier payables (FIFO aging). */
@Module({
  imports: [FinancialCenterModule],
  controllers: [PurchaseDashboardController],
  providers: [PurchaseDashboardService, PurchaseItemsService],
})
export class PurchaseDashboardModule {}
