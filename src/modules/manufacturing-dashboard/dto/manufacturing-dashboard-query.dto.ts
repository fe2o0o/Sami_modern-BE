import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';
import { FinancialCenterQueryDto } from '../../financial-center/dto/financial-center-query.dto';
import { GROUPINGS } from '../../sales-dashboard/sales-dashboard-math';
import type { Grouping } from '../../sales-dashboard/sales-dashboard-math';
import { ManufacturingOrderStatus } from '../../manufacturing/enums/manufacturing.enum';

export const ORDER_SORT = [
  'orderNumber', 'orderDate', 'productName', 'customerName', 'quantity', 'deliveryDate', 'productionDate', 'status', 'totalCost',
] as const;
export type OrderSort = (typeof ORDER_SORT)[number];

/** Order status filter: a stored status, or «late» (open and past its delivery date). */
export const ORDER_STATUS_FILTERS = [...Object.values(ManufacturingOrderStatus), 'late'] as const;
export type OrderStatusFilter = (typeof ORDER_STATUS_FILTERS)[number];

/**
 * The manufacturing dashboard's filter set — the Financial Center's period,
 * branch and comparison (same validation and windows), plus the output
 * warehouse, and the orders table's paging / search / sort / status.
 */
export class ManufacturingDashboardQueryDto extends FinancialCenterQueryDto {
  @ApiPropertyOptional({ enum: GROUPINGS, description: 'تجميع الاتجاه (تلقائي حسب طول الفترة إن لم يُحدد)' })
  @IsOptional()
  @IsIn(GROUPINGS, { message: 'نوع التجميع غير صحيح' })
  grouping?: Grouping;

  @ApiPropertyOptional({ format: 'uuid', description: 'مخزن الإنتاج (الأوامر) / مخزن الصرف (الخامات)' })
  @IsOptional()
  @IsUUID('4', { message: 'المخزن غير صحيح' })
  warehouseId?: string;

  @ApiPropertyOptional({ enum: ORDER_STATUS_FILTERS, description: 'حالة الأمر — لجدول الأوامر' })
  @IsOptional()
  @IsIn(ORDER_STATUS_FILTERS as unknown as string[], { message: 'الحالة غير صحيحة' })
  status?: OrderStatusFilter;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ default: 25, maximum: 500 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  perPage?: number;

  @ApiPropertyOptional({ description: 'رقم الأمر أو الصنف أو العميل أو رقم الفاتورة' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @ApiPropertyOptional({ enum: ORDER_SORT })
  @IsOptional()
  @IsIn(ORDER_SORT as unknown as string[], { message: 'Invalid sort field' })
  sortField?: OrderSort;

  @ApiPropertyOptional({ enum: ['asc', 'desc'] })
  @IsOptional()
  @IsIn(['asc', 'desc'])
  sortOrder?: 'asc' | 'desc';
}
