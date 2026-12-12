import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsDateString, IsEnum, IsIn, IsOptional, IsUUID } from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination-query.dto';
import { SalesInvoiceStatus } from '../enums/sales-invoice.enum';

/** Filters for the sales-invoice list. */
export class SalesInvoiceQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  fiscalYearId?: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  accountingPeriodId?: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  customerId?: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  branchId?: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  warehouseId?: string;

  @ApiPropertyOptional({ enum: SalesInvoiceStatus })
  @IsOptional()
  @IsEnum(SalesInvoiceStatus)
  status?: SalesInvoiceStatus;

  @ApiPropertyOptional({ format: 'date' })
  @IsOptional()
  @IsDateString()
  dateFrom?: string;

  @ApiPropertyOptional({ format: 'date' })
  @IsOptional()
  @IsDateString()
  dateTo?: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'موظف المبيعات (من سطور العمولة)' })
  @IsOptional()
  @IsUUID('4', { message: 'معرّف الموظف غير صالح' })
  employeeId?: string;

  /** quick = «بيع سريع» invoices only; regular = everything else. */
  @ApiPropertyOptional({ enum: ['quick', 'regular'], description: 'نوع البيع: بيع سريع / عادي' })
  @IsOptional()
  @IsIn(['quick', 'regular'], { message: 'نوع البيع غير صحيح' })
  saleKind?: 'quick' | 'regular';
}
