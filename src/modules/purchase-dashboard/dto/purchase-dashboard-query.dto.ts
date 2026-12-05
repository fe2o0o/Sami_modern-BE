import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';
import { FinancialCenterQueryDto } from '../../financial-center/dto/financial-center-query.dto';
import { GROUPINGS } from '../../sales-dashboard/sales-dashboard-math';
import type { Grouping } from '../../sales-dashboard/sales-dashboard-math';

export const PURCHASE_ACTIVITY_SORT = ['invoiceDate', 'invoiceNumber', 'supplierName', 'totalAmount', 'status'] as const;
export type PurchaseActivitySort = (typeof PURCHASE_ACTIVITY_SORT)[number];
export const PURCHASE_STATUS = ['draft', 'posted', 'reversed', 'cancelled'] as const;
export const PURCHASE_PAYMENT_TYPES = ['cash', 'credit'] as const;

/**
 * The purchase dashboard's one filter set — the Financial Center's period,
 * branch and comparison (same validation and comparison windows), plus the
 * trend grouping, an optional supplier / product focus and the recent
 * transactions table's paging / search / sort.
 */
export class PurchaseDashboardQueryDto extends FinancialCenterQueryDto {
  @ApiPropertyOptional({ enum: GROUPINGS, description: 'تجميع الاتجاه (تلقائي حسب طول الفترة إن لم يُحدد)' })
  @IsOptional()
  @IsIn(GROUPINGS, { message: 'نوع التجميع غير صحيح' })
  grouping?: Grouping;

  @ApiPropertyOptional({ format: 'uuid', description: 'قصر جدول الفواتير على مورد' })
  @IsOptional()
  @IsUUID('4', { message: 'المورد غير صحيح' })
  supplierId?: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'الصنف المعروض في اتجاه السعر ومقارنة الموردين (افتراضياً الأعلى قيمة)' })
  @IsOptional()
  @IsUUID('4', { message: 'الصنف غير صحيح' })
  productId?: string;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ default: 10, description: 'حتى 500 (للتصدير)' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  perPage?: number;

  @ApiPropertyOptional({ description: 'رقم الفاتورة أو رقم فاتورة المورد أو اسم المورد' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @ApiPropertyOptional({ enum: PURCHASE_ACTIVITY_SORT })
  @IsOptional()
  @IsIn(PURCHASE_ACTIVITY_SORT as unknown as string[], { message: 'حقل الترتيب غير صحيح' })
  sortField?: PurchaseActivitySort;

  @ApiPropertyOptional({ enum: ['asc', 'desc'] })
  @IsOptional()
  @IsIn(['asc', 'desc'], { message: 'اتجاه الترتيب غير صحيح' })
  sortOrder?: 'asc' | 'desc';

  @ApiPropertyOptional({ enum: PURCHASE_STATUS })
  @IsOptional()
  @IsIn(PURCHASE_STATUS as unknown as string[], { message: 'حالة الفاتورة غير صحيحة' })
  status?: (typeof PURCHASE_STATUS)[number];

  @ApiPropertyOptional({ enum: PURCHASE_PAYMENT_TYPES })
  @IsOptional()
  @IsIn(PURCHASE_PAYMENT_TYPES as unknown as string[], { message: 'طريقة الدفع غير صحيحة' })
  paymentType?: (typeof PURCHASE_PAYMENT_TYPES)[number];
}
