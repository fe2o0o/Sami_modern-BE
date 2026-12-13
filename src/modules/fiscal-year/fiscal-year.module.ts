import { FiscalStatusLog } from '../accounting-period/entities/fiscal-status-log.entity';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { FiscalYear } from './entities/fiscal-year.entity';
import { Role } from '../role/entities/role.entity';
import { AccountingPeriod } from '../accounting-period/entities/accounting-period.entity';
import { AccountingPeriodModule } from '../accounting-period/accounting-period.module';
import { FiscalYearService } from './fiscal-year.service';
import { FiscalYearController } from './fiscal-year.controller';
import { FiscalYearClosingService } from './fiscal-year-closing.service';
import { JournalEntryModule } from '../journal-entry/journal-entry.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([FiscalYear, Role, AccountingPeriod, FiscalStatusLog]),
    AccountingPeriodModule,
    JournalEntryModule,
  ],
  controllers: [FiscalYearController],
  providers: [FiscalYearService, FiscalYearClosingService],
  exports: [FiscalYearService, TypeOrmModule],
})
export class FiscalYearModule {}
