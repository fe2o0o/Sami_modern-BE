import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsUUID } from 'class-validator';
import { FinancialCenterQueryDto } from '../../financial-center/dto/financial-center-query.dto';
import { GROUPINGS } from '../../sales-dashboard/sales-dashboard-math';
import type { Grouping } from '../../sales-dashboard/sales-dashboard-math';
import { ContractType, EmploymentStatus } from '../../hr/enums/hr.enum';

/**
 * The HR dashboard's one filter set — the Financial Center's period, branch
 * and comparison (same validation and windows), plus the workforce scope:
 * department, employment status and contract type ("employee type").
 */
export class HrDashboardQueryDto extends FinancialCenterQueryDto {
  @ApiPropertyOptional({
    enum: GROUPINGS,
    description: 'تجميع الاتجاه (تلقائي حسب طول الفترة إن لم يُحدد)',
  })
  @IsOptional()
  @IsIn(GROUPINGS, { message: 'نوع التجميع غير صحيح' })
  grouping?: Grouping;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID('4', { message: 'القسم غير صحيح' })
  departmentId?: string;

  @ApiPropertyOptional({ enum: EmploymentStatus })
  @IsOptional()
  @IsIn(Object.values(EmploymentStatus), { message: 'حالة الموظف غير صحيحة' })
  employmentStatus?: EmploymentStatus;

  @ApiPropertyOptional({ enum: ContractType })
  @IsOptional()
  @IsIn(Object.values(ContractType), { message: 'نوع التعاقد غير صحيح' })
  contractType?: ContractType;
}
