import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsDateString, IsNumber, IsOptional, IsString, IsUUID, MaxLength, Min, ValidateNested } from 'class-validator';
import { HrCashDto } from './advance.dto';

/** «صرف أجور تصنيع» — pay a worker (part of) his manufacturing wages. */
export class PayManufacturingWagesDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID(undefined, { message: 'اختر العامل' })
  employeeId!: string;

  @ApiProperty()
  @IsNumber({}, { message: 'المبلغ يجب أن يكون رقماً' })
  @Min(0.01, { message: 'المبلغ يجب أن يكون أكبر من صفر' })
  amount!: number;

  @ApiProperty({ format: 'date' })
  @IsDateString({}, { message: 'تاريخ الصرف غير صحيح' })
  paymentDate!: string;

  @ApiProperty({ type: HrCashDto })
  @ValidateNested()
  @Type(() => HrCashDto)
  cash!: HrCashDto;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500, { message: 'الملاحظة طويلة جداً' })
  notes?: string | null;
}

export class ManufacturingWagePaymentQueryDto {
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  employeeId?: string;
}
