import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsDateString,
  IsEnum,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination-query.dto';
import { ContractStatus } from '../sales-contract.enum';

export class CreateContractItemDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID(undefined, { message: 'سطر الفاتورة غير صحيح' })
  salesInvoiceItemId!: string;

  @ApiProperty()
  @Type(() => Number)
  @IsNumber({}, { message: 'الكمية غير صحيحة' })
  @Min(0.001, { message: 'الكمية يجب أن تكون أكبر من صفر' })
  quantity!: number;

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
  @IsArray()
  @ArrayMinSize(1, { message: 'اختر صنفاً واحداً على الأقل' })
  @ValidateNested({ each: true })
  @Type(() => CreateContractItemDto)
  items!: CreateContractItemDto[];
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
