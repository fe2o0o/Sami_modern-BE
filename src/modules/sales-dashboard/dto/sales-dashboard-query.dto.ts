import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { FinancialCenterQueryDto } from '../../financial-center/dto/financial-center-query.dto';
import { GROUPINGS } from '../sales-dashboard-math';
import type { Grouping } from '../sales-dashboard-math';

export const ACTIVITY_SORT = ['invoiceDate', 'invoiceNumber', 'customerName', 'totalAmount', 'status'] as const;
export type ActivitySort = (typeof ACTIVITY_SORT)[number];
export const ACTIVITY_STATUS = ['draft', 'posted', 'reversed', 'cancelled'] as const;

/**
 * The sales dashboard's one filter set — the Financial Center's period,
 * branch and comparison (same validation and comparison windows), plus the
 * trend grouping and the recent-activity table's paging / search / sort.
 */
export class SalesDashboardQueryDto extends FinancialCenterQueryDto {
  @ApiPropertyOptional({ enum: GROUPINGS, description: 'تجميع الاتجاه (تلقائي حسب طول الفترة إن لم يُحدد)' })
  @IsOptional()
  @IsIn(GROUPINGS, { message: 'نوع التجميع غير صحيح' })
  grouping?: Grouping;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ default: 10 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  perPage?: number;

  @ApiPropertyOptional({ description: 'رقم الفاتورة أو اسم العميل' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @ApiPropertyOptional({ enum: ACTIVITY_SORT })
  @IsOptional()
  @IsIn(ACTIVITY_SORT as unknown as string[], { message: 'حقل الترتيب غير صحيح' })
  sortField?: ActivitySort;

  @ApiPropertyOptional({ enum: ['asc', 'desc'] })
  @IsOptional()
  @IsIn(['asc', 'desc'], { message: 'اتجاه الترتيب غير صحيح' })
  sortOrder?: 'asc' | 'desc';

  @ApiPropertyOptional({ enum: ACTIVITY_STATUS })
  @IsOptional()
  @IsIn(ACTIVITY_STATUS as unknown as string[], { message: 'حالة الفاتورة غير صحيحة' })
  status?: (typeof ACTIVITY_STATUS)[number];
}
