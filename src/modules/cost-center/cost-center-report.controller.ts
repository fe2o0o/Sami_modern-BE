import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CostCenterReportService } from './cost-center-report.service';
import { FinancialStatementQueryDto } from '../accounting-report/dto/financial-statement-query.dto';
import { RequirePermissions } from '../permissions/decorators/require-permissions.decorator';
import { BranchScope } from '../auth/decorators/branch-scope.decorator';

/** Read-only cost-center reports (posted lines; the year-end closing excluded). */
@ApiTags('Cost Center Reports')
@ApiBearerAuth('access-token')
@Controller('cost-centers/reports')
export class CostCenterReportController {
  constructor(private readonly reports: CostCenterReportService) {}

  @Get('income')
  @RequirePermissions('report_cost_centers.view')
  @ApiOperation({ summary: 'قائمة الدخل حسب مراكز التكلفة' })
  income(
    @Query() query: FinancialStatementQueryDto,
    @BranchScope() branchScope: string[] | null,
  ) {
    return this.reports.income(query, branchScope);
  }

  @Get('unallocated')
  @RequirePermissions('report_cost_centers.view')
  @ApiOperation({ summary: 'إيرادات ومصروفات بدون مركز تكلفة' })
  unallocated(
    @Query() query: FinancialStatementQueryDto,
    @BranchScope() branchScope: string[] | null,
  ) {
    return this.reports.unallocated(query, branchScope);
  }

  @Get('production')
  @RequirePermissions('report_cost_centers.view')
  @ApiOperation({
    summary: 'مراكز الإنتاج — المصروف الفعلي مقابل المُحمَّل شهرياً',
  })
  production(
    @Query() query: FinancialStatementQueryDto,
    @BranchScope() branchScope: string[] | null,
  ) {
    return this.reports.production(query, branchScope);
  }

  @Get('make-or-buy')
  @RequirePermissions('report_cost_centers.view')
  @ApiOperation({ summary: 'تصنيع داخلي مقابل خارجي — تكلفة الوحدة لكل منتج' })
  makeOrBuy(
    @Query() query: FinancialStatementQueryDto,
    @BranchScope() branchScope: string[] | null,
  ) {
    return this.reports.makeOrBuy(query, branchScope);
  }
}
