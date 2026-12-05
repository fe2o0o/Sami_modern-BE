import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermissions } from '../permissions/decorators/require-permissions.decorator';
import { BranchScope } from '../auth/decorators/branch-scope.decorator';
import type { BranchScope as BranchScopeType } from '../../common/utils/branch-scope.util';
import { FinancialCenterQueryDto } from './dto/financial-center-query.dto';
import { FinancialCenterLedgerService } from './financial-center-ledger.service';
import { FinancialCenterLiquidityService } from './financial-center-liquidity.service';

/**
 * Financial Intelligence Center — read-only aggregates behind the dashboard's
 * Financial workspace. One endpoint per data family (not per screen) so the
 * client loads a section's data only when the section is opened and sections
 * that share data share one request. Every endpoint takes the same filters.
 */
@ApiTags('Financial Center')
@ApiBearerAuth('access-token')
@Controller('financial-center')
@RequirePermissions('financial_center.view')
export class FinancialCenterController {
  constructor(
    private readonly ledger: FinancialCenterLedgerService,
    private readonly liquidity: FinancialCenterLiquidityService,
  ) {}

  @Get('performance')
  @ApiOperation({ summary: 'الأداء والربحية: الإيراد، تكلفة المبيعات، مجمل/تشغيلي/صافي الربح — حسب الفترة والفرع والحساب' })
  performance(@Query() q: FinancialCenterQueryDto, @BranchScope() scope: BranchScopeType) {
    return this.ledger.performance(q, scope);
  }

  @Get('expenses')
  @ApiOperation({ summary: 'تحليل المصروفات حسب الحساب ومجموعته ونوعه والفرع والفترة' })
  expenses(@Query() q: FinancialCenterQueryDto, @BranchScope() scope: BranchScopeType) {
    return this.ledger.expenses(q, scope);
  }

  @Get('position')
  @ApiOperation({ summary: 'المركز المالي: الأصول والخصوم وحقوق الملكية والنسب حتى تاريخ' })
  position(@Query() q: FinancialCenterQueryDto, @BranchScope() scope: BranchScopeType) {
    return this.ledger.position(q, scope);
  }

  @Get('liquidity')
  @ApiOperation({ summary: 'النقدية والسيولة: أرصدة الخزائن والبنوك، التدفقات الداخلة/الخارجة، المتوقع' })
  cash(@Query() q: FinancialCenterQueryDto, @BranchScope() scope: BranchScopeType) {
    return this.liquidity.liquidity(q, scope);
  }

  @Get('receivables-payables')
  @ApiOperation({ summary: 'الذمم المدينة والدائنة: الأرصدة، أعمار الديون، المتأخرات، المحصل/المدفوع' })
  receivablesPayables(@Query() q: FinancialCenterQueryDto, @BranchScope() scope: BranchScopeType) {
    return this.liquidity.receivablesPayables(q, scope);
  }
}
