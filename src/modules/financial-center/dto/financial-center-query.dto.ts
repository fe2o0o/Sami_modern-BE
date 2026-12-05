import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsDateString, IsIn, IsOptional, IsUUID, ValidateIf } from 'class-validator';

export const FC_COMPARE = ['previous', 'last_year', 'custom', 'none'] as const;
export type FcCompare = (typeof FC_COMPARE)[number];

/**
 * One filter set shared by every Financial Intelligence Center section, so a
 * KPI and its chart can never use different windows.
 *  - flow figures (revenue, expenses, cash in/out) cover [dateFrom, dateTo]
 *  - balances (cash, receivables, balance sheet) are as of dateTo
 *  - the comparison window is derived from `compare` (or compareFrom/To)
 */
export class FinancialCenterQueryDto {
  @ApiProperty({ format: 'date' })
  @IsDateString({}, { message: 'تاريخ البداية غير صحيح' })
  dateFrom!: string;

  @ApiProperty({ format: 'date' })
  @IsDateString({}, { message: 'تاريخ النهاية غير صحيح' })
  dateTo!: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID('4', { message: 'الفرع غير صحيح' })
  branchId?: string;

  @ApiPropertyOptional({ enum: FC_COMPARE, default: 'previous' })
  @IsOptional()
  @IsIn(FC_COMPARE as unknown as string[], { message: 'نوع المقارنة غير صحيح' })
  compare?: FcCompare;

  @ApiPropertyOptional({ format: 'date', description: 'بداية فترة المقارنة (عند compare=custom)' })
  @ValidateIf((o: FinancialCenterQueryDto) => o.compare === 'custom')
  @IsDateString({}, { message: 'تاريخ بداية المقارنة غير صحيح' })
  compareFrom?: string;

  @ApiPropertyOptional({ format: 'date', description: 'نهاية فترة المقارنة (عند compare=custom)' })
  @ValidateIf((o: FinancialCenterQueryDto) => o.compare === 'custom')
  @IsDateString({}, { message: 'تاريخ نهاية المقارنة غير صحيح' })
  compareTo?: string;
}
