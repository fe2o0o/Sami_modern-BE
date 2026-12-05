import { Module } from '@nestjs/common';
import { AccountingReportModule } from '../accounting-report/accounting-report.module';
import { FinancialCenterController } from './financial-center.controller';
import { FinancialCenterLedgerService } from './financial-center-ledger.service';
import { FinancialCenterLiquidityService } from './financial-center-liquidity.service';

/** Financial Intelligence Center (read-only). Reuses the accounting reports' P&L engine. */
@Module({
  imports: [AccountingReportModule],
  controllers: [FinancialCenterController],
  providers: [FinancialCenterLedgerService, FinancialCenterLiquidityService],
  // Reused by the sales dashboard (same windows, receivables rules and FIFO settlement).
  exports: [FinancialCenterLedgerService, FinancialCenterLiquidityService],
})
export class FinancialCenterModule {}
