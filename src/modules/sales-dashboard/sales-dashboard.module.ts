import { Module } from '@nestjs/common';
import { AccountingReportModule } from '../accounting-report/accounting-report.module';
import { FinancialCenterModule } from '../financial-center/financial-center.module';
import { SalesDashboardController } from './sales-dashboard.controller';
import { SalesDashboardService } from './sales-dashboard.service';
import { SalesFulfilmentService } from './sales-fulfilment.service';
import { SalesReturnsService } from './sales-returns.service';

/** Sales dashboard (read-only). Reuses the Financial Center's windows / receivables and the product income report. */
@Module({
  imports: [FinancialCenterModule, AccountingReportModule],
  controllers: [SalesDashboardController],
  providers: [SalesDashboardService, SalesFulfilmentService, SalesReturnsService],
})
export class SalesDashboardModule {}
