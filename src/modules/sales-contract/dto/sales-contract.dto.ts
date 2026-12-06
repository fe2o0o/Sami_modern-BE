import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsDateString,
  IsEnum,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination-query.dto';
import { ContractDesignMode, ContractStatus } from '../sales-contract.enum';

export class CreateContractItemDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID(undefined, { message: 'سطر الفاتورة غير صحيح' })
  salesInvoiceItemId!: string;

  /** Ignored — a contract always takes each line's full remaining quantity. Kept for older clients. */
  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'الكمية غير صحيحة' })
  quantity?: number;

  @ApiPropertyOptional({ enum: ContractDesignMode })
  @IsOptional()
  @IsEnum(ContractDesignMode, { message: 'نوع التصميم غير صحيح' })
  designMode?: ContractDesignMode;

  /** Product images the customer approved (standard design). Default: all. */
  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsUUID(undefined, { each: true, message: 'الصورة غير صحيحة' })
  selectedImageIds?: string[];

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID(undefined, { message: 'القالب غير صحيح' })
  templateId?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string | null;

  /** Specification values (by field key) — optional at creation. */
  @ApiPropertyOptional()
  @IsOptional()
  @IsObject()
  values?: Record<string, unknown>;
}

export class CreateContractDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID(undefined, { message: 'الفاتورة غير صحيحة' })
  salesInvoiceId!: string;

  @ApiPropertyOptional({ format: 'date' })
  @IsOptional()
  @IsDateString({}, { message: 'تاريخ التسليم المتوقع غير صحيح' })
  expectedDeliveryDate?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  notes?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  internalNotes?: string | null;

  @ApiProperty({ type: [CreateContractItemDto] })
  /** Optional per-line settings (template, description, specs, design). Every non-service line is included anyway. */
  @ApiPropertyOptional({ type: [CreateContractItemDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateContractItemDto)
  items?: CreateContractItemDto[];
}

export class UpdateContractDto {
  @ApiPropertyOptional({ format: 'date' })
  @IsOptional()
  @IsDateString({}, { message: 'تاريخ التسليم المتوقع غير صحيح' })
  expectedDeliveryDate?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  notes?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  internalNotes?: string | null;
}

export class SaveSpecDto {
  /** Switch the item to another template (values of unknown keys are dropped). */
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID(undefined, { message: 'القالب غير صحيح' })
  templateId?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string | null;

  @ApiProperty()
  @IsObject()
  values!: Record<string, unknown>;
}

export class ReopenContractDto {
  @ApiProperty()
  @IsString({ message: 'سبب إعادة الفتح مطلوب' })
  @MaxLength(1000)
  reason!: string;
}

export class CancelContractDto {
  @ApiProperty()
  @IsString({ message: 'سبب الإلغاء مطلوب' })
  @MaxLength(1000)
  reason!: string;
}

export class ContractQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: ContractStatus })
  @IsOptional()
  @IsEnum(ContractStatus, { message: 'الحالة غير صحيحة' })
  status?: ContractStatus;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  salesInvoiceId?: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  customerId?: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  branchId?: string;

  @ApiPropertyOptional({ format: 'date' })
  @IsOptional()
  @IsDateString()
  dateFrom?: string;

  @ApiPropertyOptional({ format: 'date' })
  @IsOptional()
  @IsDateString()
  dateTo?: string;
}

export class SaveDesignDto {
  @ApiProperty({ enum: ContractDesignMode })
  @IsEnum(ContractDesignMode, { message: 'نوع التصميم غير صحيح' })
  designMode!: ContractDesignMode;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsUUID(undefined, { each: true, message: 'الصورة غير صحيحة' })
  selectedImageIds?: string[];
}

/** Multipart text fields that come with the sketch files (canvas JSON + PNG preview). */
export class SaveSketchDto {
  @ApiProperty()
  @Type(() => Number)
  @IsNumber({}, { message: 'مقاس الرسم غير صحيح' })
  @Min(50, { message: 'مقاس الرسم غير صحيح' })
  @Max(4000, { message: 'مقاس الرسم غير صحيح' })
  width!: number;

  @ApiProperty()
  @Type(() => Number)
  @IsNumber({}, { message: 'مقاس الرسم غير صحيح' })
  @Min(50, { message: 'مقاس الرسم غير صحيح' })
  @Max(4000, { message: 'مقاس الرسم غير صحيح' })
  height!: number;
}
