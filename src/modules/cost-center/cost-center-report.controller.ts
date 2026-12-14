import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CostCenterReportService } from './cost-center-report.service';
import { FinancialStatementQueryDto } from '../accounting-report/dto/financial-statement-query.dto';
import { RequirePermissions } from '../permissions/decorators/require-permissions.decorator';
import { BranchScope } from '../auth/decorators/branch-scope.decorator';
import { CostCenterDashboardService } from './cost-center-dashboard.service';
import {
  CostCenterDashboardQueryDto,
  CostCenterDetailQueryDto,
  CostCenterLinesQueryDto,
} from './dto/cost-center-dashboard.dto';
import { CostCenterTargetPipe } from './pipes/cost-center-target.pipe';

/** Read-only cost-center reports (posted lines; the year-end closing excluded). */
@ApiTags('Cost Center Reports')
@ApiBearerAuth('access-token')
@Controller('cost-centers/reports')
export class CostCenterReportController {
  constructor(
    private readonly reports: CostCenterReportService,
    private readonly dashboardService: CostCenterDashboardService,
  ) {}

  @Get('dashboard')
  @RequirePermissions('report_cost_centers.view')
  @ApiOperation({
    summary: 'لوحة مراكز التكلفة — المؤشرات والتوزيع والاتجاه والمقارنة',
  })
  dashboard(
    @Query() query: CostCenterDashboardQueryDto,
    @BranchScope() branchScope: string[] | null,
  ) {
    return this.dashboardService.dashboard(query, branchScope);
  }

  /** `:id` = a center id, or `unallocated` for the lines with no center. */
  @Get('center/:id')
  @RequirePermissions('report_cost_centers.view')
  @ApiOperation({ summary: 'تفاصيل مركز تكلفة — الحسابات والاتجاه' })
  centerDetail(
    @Param('id', CostCenterTargetPipe) id: string,
    @Query() query: CostCenterDetailQueryDto,
    @BranchScope() branchScope: string[] | null,
  ) {
    return this.dashboardService.detail(id, query, branchScope);
  }

  @Get('center/:id/lines')
  @RequirePermissions('report_cost_centers.view')
  @ApiOperation({ summary: 'حركات مركز تكلفة (قيود مرحّلة، مقسّمة صفحات)' })
  centerLines(
    @Param('id', CostCenterTargetPipe) id: string,
    @Query() query: CostCenterLinesQueryDto,
    @BranchScope() branchScope: string[] | null,
  ) {
    return this.dashboardService.lines(id, query, branchScope);
  }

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
