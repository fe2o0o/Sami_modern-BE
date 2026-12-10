import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination-query.dto';
import { StockAuditEntryMode, StockAuditReason, StockAuditStatus } from '../stock-audit.enum';

export class CreateStockAuditDto {
  @ApiProperty()
  @IsString()
  @MinLength(2, { message: 'عنوان الجرد مطلوب' })
  @MaxLength(200)
  title!: string;

  @ApiPropertyOptional({ format: 'date' })
  @IsOptional()
  @IsDateString({}, { message: 'تاريخ الجرد غير صحيح' })
  plannedDate?: string | null;

  /** The warehouses to count — one sheet each, grouped by their branch. */
  @ApiProperty({ type: [String] })
  @IsArray()
  @ArrayMinSize(1, { message: 'اختر مخزناً واحداً على الأقل' })
  @ArrayMaxSize(500)
  @IsUUID(undefined, { each: true, message: 'المخزن غير صحيح' })
  warehouseIds!: string[];

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  blind?: boolean;

  /** Freeze the warehouse's stock while its sheet is being counted (applies to every sheet; editable per sheet). */
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  freezeStock?: boolean;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsUUID(undefined, { each: true, message: 'التصنيف غير صحيح' })
  categoryIds?: string[] | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string | null;
}

export class UpdateStockAuditDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MinLength(2, { message: 'عنوان الجرد مطلوب' })
  @MaxLength(200)
  title?: string;

  @ApiPropertyOptional({ format: 'date' })
  @IsOptional()
  @IsDateString({}, { message: 'تاريخ الجرد غير صحيح' })
  plannedDate?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  blind?: boolean;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsUUID(undefined, { each: true, message: 'التصنيف غير صحيح' })
  categoryIds?: string[] | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string | null;
}

export class AddAuditWarehousesDto {
  @ApiProperty({ type: [String] })
  @IsArray()
  @ArrayMinSize(1, { message: 'اختر مخزناً واحداً على الأقل' })
  @IsUUID(undefined, { each: true, message: 'المخزن غير صحيح' })
  warehouseIds!: string[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  freezeStock?: boolean;
}

export class StockAuditQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: StockAuditStatus })
  @IsOptional()
  @IsEnum(StockAuditStatus)
  status?: StockAuditStatus;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  branchId?: string;

  /** Audit date = the planned date, else the day it was created. */
  @ApiPropertyOptional({ example: '2026-12-01' })
  @IsOptional()
  @IsDateString({}, { message: 'التاريخ غير صحيح' })
  dateFrom?: string;

  @ApiPropertyOptional({ example: '2026-12-31' })
  @IsOptional()
  @IsDateString({}, { message: 'التاريخ غير صحيح' })
  dateTo?: string;
}

export class AssignEmployeesDto {
  @ApiProperty({ type: [String] })
  @IsArray()
  @ArrayMaxSize(50)
  @IsUUID(undefined, { each: true, message: 'الموظف غير صحيح' })
  employeeIds!: string[];
}

export class UpdateAuditBranchDto {
  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  @IsOptional()
  @IsUUID(undefined, { message: 'المشرف غير صحيح' })
  supervisorEmployeeId?: string | null;
}

export class UpdateSheetDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  freezeStock?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string | null;
}

export class CountEntryDto {
  /** The sheet line — or `productId` / `code` (product code or barcode) to add / find a line. */
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID(undefined, { message: 'السطر غير صحيح' })
  lineId?: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID(undefined, { message: 'المنتج غير صحيح' })
  productId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(100)
  code?: string;

  @ApiProperty()
  @Type(() => Number)
  @IsNumber({}, { message: 'الكمية المعدودة يجب أن تكون رقماً' })
  @Min(0, { message: 'الكمية المعدودة لا يمكن أن تكون سالبة' })
  qty!: number;

  @ApiPropertyOptional({ enum: StockAuditEntryMode, default: StockAuditEntryMode.SET })
  @IsOptional()
  @IsEnum(StockAuditEntryMode)
  mode?: StockAuditEntryMode;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(100)
  location?: string | null;
}

export class SaveCountsDto {
  @ApiProperty({ type: [CountEntryDto] })
  @IsArray()
  @ArrayMinSize(1, { message: 'لا توجد كميات للحفظ' })
  @ArrayMaxSize(5000)
  @ValidateNested({ each: true })
  @Type(() => CountEntryDto)
  entries!: CountEntryDto[];

  /** Scanned with the camera (portal) — recorded in the entry trail. */
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  scanned?: boolean;

  /** Imported from an Excel file (after its preview) — recorded in the entry trail. */
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  excel?: boolean;
}

export class LineReasonDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID(undefined, { message: 'السطر غير صحيح' })
  lineId!: string;

  @ApiPropertyOptional({ enum: StockAuditReason, nullable: true })
  @IsOptional()
  @IsEnum(StockAuditReason, { message: 'سبب الفرق غير صحيح' })
  reasonCode?: StockAuditReason | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string | null;
}

export class SaveReasonsDto {
  @ApiProperty({ type: [LineReasonDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => LineReasonDto)
  lines!: LineReasonDto[];
}

export class SubmitSheetDto {
  /** Treat lines nobody counted as zero on the shelf (else submitting needs every line counted). */
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  uncountedAsZero?: boolean;
}

export class ReturnSheetDto {
  @ApiProperty()
  @IsString()
  @MinLength(3, { message: 'اكتب سبب الإرجاع (3 أحرف على الأقل)' })
  @MaxLength(1000)
  note!: string;

  /** Lines to recount (empty = the whole sheet stays as counted, just reopened). */
  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsUUID(undefined, { each: true, message: 'السطر غير صحيح' })
  lineIds?: string[];
}

export class LineCostDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID(undefined, { message: 'السطر غير صحيح' })
  lineId!: string;

  @ApiProperty()
  @Type(() => Number)
  @IsNumber({}, { message: 'التكلفة يجب أن تكون رقماً' })
  @Min(0, { message: 'التكلفة لا يمكن أن تكون سالبة' })
  unitCost!: number;
}

export class ApproveSheetDto {
  /** Costs for surplus lines that have no average or cost price. */
  @ApiPropertyOptional({ type: [LineCostDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => LineCostDto)
  costs?: LineCostDto[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string | null;
}

export class ReverseSheetDto {
  @ApiProperty({ minLength: 3 })
  @IsString()
  @MinLength(3, { message: 'سبب العكس مطلوب (3 أحرف على الأقل)' })
  reason!: string;

  @ApiProperty({ format: 'date' })
  @IsDateString({}, { message: 'تاريخ العكس غير صحيح' })
  reversalDate!: string;
}

export class CancelDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  reason?: string | null;
}
