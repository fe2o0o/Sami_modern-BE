import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermissions } from '../permissions/decorators/require-permissions.decorator';
import { BranchScope } from '../auth/decorators/branch-scope.decorator';
import type { BranchScope as BranchScopeType } from '../../common/utils/branch-scope.util';
import { PurchaseDashboardQueryDto } from './dto/purchase-dashboard-query.dto';
import { PurchaseDashboardService } from './purchase-dashboard.service';
import { PurchaseItemsService } from './purchase-items.service';

/** Opens the dashboard's Purchases tab; every endpoint also needs its data permission. */
export const PURCHASE_DASHBOARD = 'purchase_dashboard.view';

/**
 * Purchase dashboard — read-only aggregates behind the dashboard's Purchases
 * tab. One endpoint per data family; every endpoint takes the same filters
 * (period / branch / comparison, as the Financial Center) and is limited to the
 * caller's branches. Supplier balances need the suppliers permission too;
 * returns need the purchase-returns permission.
 */
@ApiTags('Purchase Dashboard')
@ApiBearerAuth('access-token')
@Controller('purchase-dashboard')
export class PurchaseDashboardController {
  constructor(
    private readonly purchases: PurchaseDashboardService,
    private readonly items: PurchaseItemsService,
  ) {}

  @Get('performance')
  @RequirePermissions(PURCHASE_DASHBOARD, 'purchase_invoices.view')
  @ApiOperation({
    summary:
      'مؤشرات المشتريات والاتجاه والمقارنة الشهرية/الربعية/السنوية والتوزيع حسب التصنيف والمورد والفرع',
  })
  performance(
    @Query() q: PurchaseDashboardQueryDto,
    @BranchScope() scope: BranchScopeType,
  ) {
    return this.purchases.performance(q, scope);
  }

  @Get('suppliers')
  @RequirePermissions(
    PURCHASE_DASHBOARD,
    'purchase_invoices.view',
    'suppliers.view',
  )
  @ApiOperation({
    summary: 'أداء الموردين: المشتريات والمرتجعات والمدفوع والمستحق والحصة',
  })
  suppliers(
    @Query() q: PurchaseDashboardQueryDto,
    @BranchScope() scope: BranchScopeType,
  ) {
    return this.purchases.suppliers(q, scope);
  }

  @Get('products')
  @RequirePermissions(PURCHASE_DASHBOARD, 'purchase_invoices.view')
  @ApiOperation({
    summary:
      'الأصناف والخامات المشتراة: الكمية والقيمة والتصنيف وتغير السعر ومقارنة الموردين',
  })
  products(
    @Query() q: PurchaseDashboardQueryDto,
    @BranchScope() scope: BranchScopeType,
  ) {
    return this.items.products(q, scope);
  }

  @Get('returns')
  @RequirePermissions(
    PURCHASE_DASHBOARD,
    'purchase_invoices.view',
    'purchase_returns.view',
  )
  @ApiOperation({
    summary:
      'مردودات المشتريات: القيمة والنسبة والاتجاه والتوزيع وسطور المرتجعات',
  })
  returns(
    @Query() q: PurchaseDashboardQueryDto,
    @BranchScope() scope: BranchScopeType,
  ) {
    return this.items.returns(q, scope);
  }

  @Get('payables')
  @RequirePermissions(
    PURCHASE_DASHBOARD,
    'purchase_invoices.view',
    'suppliers.view',
  )
  @ApiOperation({
    summary: 'المدفوعات والمستحقات للموردين: الرصيد، المتأخر، الأعمار، الاتجاه',
  })
  payables(
    @Query() q: PurchaseDashboardQueryDto,
    @BranchScope() scope: BranchScopeType,
  ) {
    return this.purchases.payables(q, scope);
  }

  @Get('activity')
  @RequirePermissions(PURCHASE_DASHBOARD, 'purchase_invoices.view')
  @ApiOperation({
    summary:
      'أحدث فواتير المشتريات (صفحات، بحث، ترتيب، تصفية) مع المدفوع والمتبقي',
  })
  activity(
    @Query() q: PurchaseDashboardQueryDto,
    @BranchScope() scope: BranchScopeType,
  ) {
    return this.purchases.activity(q, scope);
  }
}
