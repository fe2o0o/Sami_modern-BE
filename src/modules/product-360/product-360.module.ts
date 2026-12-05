import { Module } from '@nestjs/common';
import { AccountingReportModule } from '../accounting-report/accounting-report.module';
import { Product360Controller } from './product-360.controller';
import { Product360Service } from './product-360.service';

@Module({
  imports: [AccountingReportModule],
  controllers: [Product360Controller],
  providers: [Product360Service],
})
export class Product360Module {}
