import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsUUID } from 'class-validator';
import { FinancialCenterQueryDto } from '../../financial-center/dto/financial-center-query.dto';

/**
 * Product 360° filters: the workspace period, branch and comparison (same
 * validation and comparison windows as the Financial Center) + one warehouse.
 */
export class Product360QueryDto extends FinancialCenterQueryDto {
  @ApiPropertyOptional({ format: 'uuid', description: 'المخزن (اختياري)' })
  @IsOptional()
  @IsUUID(undefined, { message: 'المخزن غير صحيح' })
  warehouseId?: string;
}
