import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength, MinLength } from 'class-validator';

/** Body of reopening a fiscal year or an accounting period — the reason is mandatory. */
export class ReopenDto {
  @ApiProperty({ example: 'تصحيح فاتورة مُرحّلة بتاريخ خاطئ' })
  @IsString({ message: 'سبب إعادة الفتح مطلوب' })
  @MinLength(5, { message: 'سبب إعادة الفتح يجب ألا يقل عن 5 أحرف' })
  @MaxLength(500, { message: 'سبب إعادة الفتح يجب ألا يتجاوز 500 حرف' })
  reason!: string;
}
