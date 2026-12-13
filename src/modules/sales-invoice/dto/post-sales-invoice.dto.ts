import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional } from 'class-validator';

/** Optional body of POST /sales-invoices/:id/post. */
export class PostSalesInvoiceDto {
  @ApiPropertyOptional({
    default: false,
    description:
      'الموافقة على ترحيل كميات تتجاوز المتاح في المخزن (تُحجز ويُسلَّم الفرق عند توفره)',
  })
  @IsOptional()
  @IsBoolean({ message: 'قيمة الموافقة على تجاوز المتاح يجب أن تكون منطقية' })
  allowOversell?: boolean;
}
