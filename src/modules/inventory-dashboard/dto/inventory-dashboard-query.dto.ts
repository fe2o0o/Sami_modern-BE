import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';
import { FinancialCenterQueryDto } from '../../financial-center/dto/financial-center-query.dto';
import { GROUPINGS } from '../../sales-dashboard/sales-dashboard-math';
import type { Grouping } from '../../sales-dashboard/sales-dashboard-math';
import { ProductType } from '../../product/enums/product-type.enum';

/** Product types that hold stock (services never do). */
export const STOCK_PRODUCT_TYPES = [ProductType.RAW_MATERIAL, ProductType.SEMI_FINISHED, ProductType.FINISHED_PRODUCT] as const;

export const STOCK_STATUSES = ['negative', 'out', 'critical', 'low', 'over', 'ok'] as const;
export type StockStatus = (typeof STOCK_STATUSES)[number];

/** Low stock is judged per warehouse (default) or on each product's total across the warehouses in scope. */
export const LOW_STOCK_BASES = ['warehouse', 'company'] as const;
export type LowStockBasis = (typeof LOW_STOCK_BASES)[number];

/** Business events a stock movement is classified into (EVENT_SQL). */
export const MOVEMENT_EVENTS = [
  'opening', 'opening_reversal', 'purchase', 'purchase_reversal', 'purchase_return', 'purchase_return_reversal',
  'sale', 'sale_reversal', 'sale_return', 'sale_return_reversal', 'mto_reclass',
  'production_output', 'production_reversal', 'production_consumption', 'production_material_in',
  'transfer_in', 'transfer_out', 'adjustment_in', 'adjustment_out', 'other',
] as const;
export type MovementEvent = (typeof MOVEMENT_EVENTS)[number];

export const STOCK_LEVEL_SORT = [
  'code', 'name', 'category', 'warehouse', 'onHand', 'reserved', 'available', 'avgCost', 'value', 'lastMovement', 'status',
] as const;
export type StockLevelSort = (typeof STOCK_LEVEL_SORT)[number];

/**
 * The inventory dashboard's one filter set — the Financial Center's period,
 * branch and comparison (same validation and windows), plus the inventory
 * scope (warehouse, category with its sub-categories, product, product type)
 * and the stock levels table's paging / search / sort / status.
 */
export class InventoryDashboardQueryDto extends FinancialCenterQueryDto {
  @ApiPropertyOptional({ enum: GROUPINGS, description: 'تجميع الاتجاه (تلقائي حسب طول الفترة إن لم يُحدد)' })
  @IsOptional()
  @IsIn(GROUPINGS, { message: 'نوع التجميع غير صحيح' })
  grouping?: Grouping;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID('4', { message: 'المخزن غير صحيح' })
  warehouseId?: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'التصنيف مع تصنيفاته الفرعية' })
  @IsOptional()
  @IsUUID('4', { message: 'التصنيف غير صحيح' })
  categoryId?: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID('4', { message: 'الصنف غير صحيح' })
  productId?: string;

  @ApiPropertyOptional({ enum: STOCK_PRODUCT_TYPES })
  @IsOptional()
  @IsIn(STOCK_PRODUCT_TYPES as unknown as string[], { message: 'نوع الصنف غير صحيح' })
  productType?: (typeof STOCK_PRODUCT_TYPES)[number];

  @ApiPropertyOptional({ enum: LOW_STOCK_BASES, default: 'warehouse' })
  @IsOptional()
  @IsIn(LOW_STOCK_BASES as unknown as string[], { message: 'أساس النواقص غير صحيح' })
  lowStockBasis?: LowStockBasis;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ default: 25, description: 'حتى 500 (للتصدير)' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  perPage?: number;

  @ApiPropertyOptional({ description: 'كود الصنف أو اسمه أو الباركود' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @ApiPropertyOptional({ enum: STOCK_LEVEL_SORT })
  @IsOptional()
  @IsIn(STOCK_LEVEL_SORT as unknown as string[], { message: 'حقل الترتيب غير صحيح' })
  sortField?: StockLevelSort;

  @ApiPropertyOptional({ enum: ['asc', 'desc'] })
  @IsOptional()
  @IsIn(['asc', 'desc'], { message: 'اتجاه الترتيب غير صحيح' })
  sortOrder?: 'asc' | 'desc';

  @ApiPropertyOptional({ enum: MOVEMENT_EVENTS, description: 'سجل الحركات: نوع الحركة' })
  @IsOptional()
  @IsIn(MOVEMENT_EVENTS as unknown as string[], { message: 'نوع الحركة غير صحيح' })
  event?: MovementEvent;

  @ApiPropertyOptional({ enum: STOCK_STATUSES })
  @IsOptional()
  @IsIn(STOCK_STATUSES as unknown as string[], { message: 'حالة المخزون غير صحيحة' })
  status?: StockStatus;
}
