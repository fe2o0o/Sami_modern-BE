import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export class CostAllocationTargetDto {
  @ApiProperty()
  @IsUUID('4', { message: 'المركز المستفيد غير صحيح' })
  costCenterId!: string;

  @ApiProperty({ example: 40 })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 }, { message: 'النسبة غير صحيحة' })
  @Min(0.0001, { message: 'النسبة يجب أن تكون أكبر من صفر' })
  @Max(100, { message: 'النسبة لا تتجاوز 100%' })
  percent!: number;
}

/** Create / replace a distribution key (rule + its targets). */
export class SaveCostAllocationRuleDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty({ message: 'اسم مفتاح التوزيع مطلوب' })
  @MaxLength(255)
  name!: string;

  @ApiProperty()
  @IsUUID('4', { message: 'مركز المصدر غير صحيح' })
  sourceCostCenterId!: string;

  /** One expense account; omitted = every expense account of the source. */
  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsUUID('4', { message: 'الحساب غير صحيح' })
  accountId?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsString()
  notes?: string | null;

  @ApiProperty({ type: [CostAllocationTargetDto] })
  @IsArray()
  @ArrayMinSize(1, { message: 'أضف مركزاً مستفيداً واحداً على الأقل' })
  @ValidateNested({ each: true })
  @Type(() => CostAllocationTargetDto)
  targets!: CostAllocationTargetDto[];
}

export class CostAllocationPeriodDto {
  @ApiProperty()
  @IsUUID('4', { message: 'الفترة المحاسبية غير صحيحة' })
  accountingPeriodId!: string;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string | null;
}

export class ReverseCostAllocationDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty({ message: 'سبب العكس مطلوب' })
  @MaxLength(500)
  reason!: string;
}
