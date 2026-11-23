import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsArray, IsBoolean, IsInt, ValidateNested, IsNotEmpty, IsNumber, IsOptional, IsString, IsUUID, MaxLength, Min } from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/** A production stage in the master list (تقطيع، نجارة …). */
export class CreateManufacturingStageDto {
  @ApiProperty({ description: 'اسم المرحلة' })
  @Transform(trim)
  @IsString({ message: 'اسم المرحلة مطلوب' })
  @IsNotEmpty({ message: 'اسم المرحلة مطلوب' })
  @MaxLength(100, { message: 'اسم المرحلة طويل جداً' })
  name!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || null : value))
  @IsString()
  @MaxLength(100, { message: 'الاسم بالإنجليزية طويل جداً' })
  nameEn?: string | null;

  @ApiPropertyOptional({ description: 'الترتيب الافتراضي' })
  @IsOptional()
  @IsInt({ message: 'الترتيب يجب أن يكون رقماً صحيحاً' })
  @Min(0, { message: 'الترتيب لا يمكن أن يكون سالباً' })
  sortOrder?: number;

  @ApiPropertyOptional({ description: 'المدة المعتادة بالأيام' })
  @IsOptional()
  @IsInt({ message: 'المدة يجب أن تكون عدد أيام صحيحاً' })
  @Min(0, { message: 'المدة لا يمكن أن تكون سالبة' })
  defaultDays?: number | null;

  @ApiPropertyOptional({ description: 'سعر المرحلة الافتراضي للوحدة (أجر العامل)' })
  @IsOptional()
  @IsNumber({}, { message: 'سعر المرحلة يجب أن يكون رقماً' })
  @Min(0, { message: 'سعر المرحلة لا يمكن أن يكون سالباً' })
  defaultUnitWage?: number | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean({ message: 'الحالة يجب أن تكون قيمة منطقية' })
  isActive?: boolean;
}

export class UpdateManufacturingStageDto extends PartialType(CreateManufacturingStageDto) {}

/** One worker on an order stage: the employee + his share of the stage rate per unit. */
export class StageWorkerDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID(undefined, { message: 'اختر العامل' })
  employeeId!: string;

  @ApiProperty({ description: 'نصيب العامل من سعر المرحلة للوحدة' })
  @IsNumber({}, { message: 'سعر العامل يجب أن يكون رقماً' })
  @Min(0, { message: 'سعر العامل لا يمكن أن يكون سالباً' })
  unitWage!: number;
}

/** One stage on a product's route or an order's stage list (in the array's order). */
export class StageRouteLineDto {
  /** Existing order-stage row (keeps its progress); omitted for a new line. */
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID(undefined, { message: 'سطر المرحلة غير صحيح' })
  id?: string | null;

  @ApiProperty({ format: 'uuid' })
  @IsUUID(undefined, { message: 'اختر المرحلة' })
  stageId!: string;

  @ApiPropertyOptional({ description: 'المدة المتوقعة بالأيام' })
  @IsOptional()
  @IsInt({ message: 'المدة يجب أن تكون عدد أيام صحيحاً' })
  @Min(0, { message: 'المدة لا يمكن أن تكون سالبة' })
  expectedDays?: number | null;

  @ApiPropertyOptional({ description: 'سعر المرحلة للوحدة (أجر العامل)' })
  @IsOptional()
  @IsNumber({}, { message: 'سعر المرحلة يجب أن يكون رقماً' })
  @Min(0, { message: 'سعر المرحلة لا يمكن أن يكون سالباً' })
  unitWage?: number | null;

  /** Order lines only (legacy, one worker): the employee who does the stage. */
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID(undefined, { message: 'اختر العامل' })
  employeeId?: string | null;

  /** Order lines only: the stage's workers, each with his rate — the stage rate is their sum. */
  @ApiPropertyOptional({ type: [StageWorkerDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => StageWorkerDto)
  workers?: StageWorkerDto[];
}

/** Start / finish / undo a stage — optional note kept on the stage. */
export class StageProgressDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(1000, { message: 'الملاحظة طويلة جداً' })
  notes?: string | null;

  /** On «إنهاء»: the worker (if not set on the order yet) and the wage per unit. */
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID(undefined, { message: 'اختر العامل' })
  employeeId?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber({}, { message: 'سعر المرحلة يجب أن يكون رقماً' })
  @Min(0, { message: 'سعر المرحلة لا يمكن أن يكون سالباً' })
  unitWage?: number | null;

  /** On «إنهاء»: the workers who did it, each with his rate (replaces the order's list). */
  @ApiPropertyOptional({ type: [StageWorkerDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => StageWorkerDto)
  workers?: StageWorkerDto[];
}
