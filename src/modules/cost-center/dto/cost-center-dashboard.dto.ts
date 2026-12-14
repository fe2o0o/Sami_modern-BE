import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { FinancialCenterQueryDto } from '../../financial-center/dto/financial-center-query.dto';
import { CostCenterType } from '../enums/cost-center.enum';

const toBool = ({ value }: { value: unknown }) =>
  value === true || value === 'true' || value === '1';

/**
 * One filter set for every widget of the cost-center dashboard (date window,
 * comparison, branch — the same contract as the other dashboard tabs) plus:
 *  - costCenterId: a center and everything under it
 *  - type: only centers of this type
 *  - beforeAllocation (D5): leave out «توزيع مراكز التكلفة» entries
 */
export class CostCenterDashboardQueryDto extends FinancialCenterQueryDto {
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID('4', { message: 'مركز التكلفة غير صحيح' })
  costCenterId?: string;

  @ApiPropertyOptional({ enum: CostCenterType })
  @IsOptional()
  @IsIn(Object.values(CostCenterType), { message: 'نوع المركز غير صحيح' })
  type?: CostCenterType;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  beforeAllocation?: boolean;
}

/** Same filter (center / type come from the path), for the drill-down. */
export class CostCenterDetailQueryDto extends FinancialCenterQueryDto {
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  beforeAllocation?: boolean;
}

export const CC_LINE_SECTIONS = ['revenue', 'expense'] as const;

/** Paginated journal lines behind a center (or the unallocated bucket). */
export class CostCenterLinesQueryDto extends CostCenterDetailQueryDto {
  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ default: 25 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  perPage?: number;

  @ApiPropertyOptional({ description: 'رقم القيد / الوصف / المرجع / الحساب' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID('4', { message: 'الحساب غير صحيح' })
  accountId?: string;

  @ApiPropertyOptional({ enum: CC_LINE_SECTIONS })
  @IsOptional()
  @IsIn(CC_LINE_SECTIONS)
  section?: (typeof CC_LINE_SECTIONS)[number];
}
