import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermissions } from '../permissions/decorators/require-permissions.decorator';
import { BranchScope } from '../auth/decorators/branch-scope.decorator';
import type { BranchScope as BranchScopeType } from '../../common/utils/branch-scope.util';
import { SalesDashboardQueryDto } from './dto/sales-dashboard-query.dto';
import { SalesDashboardService } from './sales-dashboard.service';
import { SalesFulfilmentService } from './sales-fulfilment.service';
import { SalesReturnsService } from './sales-returns.service';

/** Opens the dashboard's Sales tab; every endpoint also needs its data permission. */
export const SALES_DASHBOARD = 'sales_dashboard.view';

/**
 * Sales dashboard — read-only aggregates behind the dashboard's Sales tab.
 * One endpoint per data family; every endpoint takes the same filters
 * (period / branch / comparison, as the Financial Center) and is limited to the
 * caller's branches. Customer balances need the customers permission too;
 * delivery figures need the delivery-orders permission; return analytics need
 * the sales-returns permission.
 */
@ApiTags('Sales Dashboard')
@ApiBearerAuth('access-token')
@Controller('sales-dashboard')
export class SalesDashboardController {
  constructor(
    private readonly sales: SalesDashboardService,
    private readonly fulfilment: SalesFulfilmentService,
    private readonly salesReturns: SalesReturnsService,
  ) {}

  @Get('performance')
  @RequirePermissions(SALES_DASHBOARD, 'sales_invoices.view')
  @ApiOperation({
    summary:
      'مؤشرات المبيعات والاتجاه وتوزيعها حسب طريقة الدفع والحالة والفرع ومندوب المبيعات',
  })
  performance(
    @Query() q: SalesDashboardQueryDto,
    @BranchScope() scope: BranchScopeType,
  ) {
    return this.sales.performance(q, scope);
  }

  @Get('products')
  @RequirePermissions(SALES_DASHBOARD, 'sales_invoices.view')
  @ApiOperation({
    summary: 'الأصناف الأكثر مبيعاً وربحية، التصنيفات، والمرتجعات',
  })
  products(
    @Query() q: SalesDashboardQueryDto,
    @BranchScope() scope: BranchScopeType,
  ) {
    return this.fulfilment.products(q, scope);
  }

  @Get('customers')
  @RequirePermissions(SALES_DASHBOARD, 'sales_invoices.view', 'customers.view')
  @ApiOperation({
    summary: 'أهم العملاء وتقسيمهم (جديد / عائد / عالي القيمة / غير نشط)',
  })
  customers(
    @Query() q: SalesDashboardQueryDto,
    @BranchScope() scope: BranchScopeType,
  ) {
    return this.sales.customers(q, scope);
  }

  @Get('receivables')
  @RequirePermissions(SALES_DASHBOARD, 'sales_invoices.view', 'customers.view')
  @ApiOperation({
    summary:
      'المبيعات والتحصيل: المفوتر، المحصل، نسبة التحصيل، أعمار الذمم والمتأخرات',
  })
  receivables(
    @Query() q: SalesDashboardQueryDto,
    @BranchScope() scope: BranchScopeType,
  ) {
    return this.sales.receivables(q, scope);
  }

  @Get('deliveries')
  @RequirePermissions(SALES_DASHBOARD, 'sales_deliveries.view')
  @ApiOperation({
    summary:
      'التسليم: أوامر الفترة حسب الحالة، المتأخر، نسبة الإنجاز ومدة التسليم',
  })
  deliveries(
    @Query() q: SalesDashboardQueryDto,
    @BranchScope() scope: BranchScopeType,
  ) {
    return this.fulfilment.deliveries(q, scope);
  }

  @Get('returns')
  @RequirePermissions(SALES_DASHBOARD, 'sales_invoices.view', 'sales_returns.view')
  @ApiOperation({
    summary:
      'مرتجعات المبيعات: القيمة والنسبة والربح الضائع، الاتجاه، الأصناف والعملاء والمندوبين والفروع، مدة الإرجاع وطريقة التعامل',
  })
  returns(
    @Query() q: SalesDashboardQueryDto,
    @BranchScope() scope: BranchScopeType,
  ) {
    return this.salesReturns.returns(q, scope);
  }

  @Get('activity')
  @RequirePermissions(SALES_DASHBOARD, 'sales_invoices.view')
  @ApiOperation({
    summary: 'أحدث الفواتير (صفحات، بحث، ترتيب) مع المدفوع والمتبقي',
  })
  activity(
    @Query() q: SalesDashboardQueryDto,
    @BranchScope() scope: BranchScopeType,
  ) {
    return this.sales.activity(q, scope);
  }
}
