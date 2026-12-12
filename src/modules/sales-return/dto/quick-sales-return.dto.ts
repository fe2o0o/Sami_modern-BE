import { ApiPropertyOptional, OmitType } from '@nestjs/swagger';
import { IsDateString, IsOptional } from 'class-validator';
import { CreateSalesReturnDto } from './create-sales-return.dto';

/**
 * «مرتجع سريع»: a cash invoice's return, created and posted in one call. The
 * fiscal year / period come from the return date (today by default).
 */
export class QuickSalesReturnDto extends OmitType(CreateSalesReturnDto, ['returnDate', 'fiscalYearId', 'accountingPeriodId'] as const) {
  @ApiPropertyOptional({ format: 'date', description: 'تاريخ المرتجع (افتراضياً اليوم)' })
  @IsOptional()
  @IsDateString({}, { message: 'تاريخ المردود غير صحيح' })
  returnDate?: string;
}
