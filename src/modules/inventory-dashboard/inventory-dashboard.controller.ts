import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermissions } from '../permissions/decorators/require-permissions.decorator';
import { BranchScope } from '../auth/decorators/branch-scope.decorator';
import type { BranchScope as BranchScopeType } from '../../common/utils/branch-scope.util';
import { InventoryDashboardQueryDto } from './dto/inventory-dashboard-query.dto';
import { InventoryDashboardService } from './inventory-dashboard.service';
import { InventoryAnalysisService } from './inventory-analysis.service';
import { InventoryHealthService } from './inventory-health.service';
import { InventoryOperationsService } from './inventory-operations.service';

/** Opens the dashboard's Inventory tab; every endpoint also needs its data permission. */
export const INVENTORY_DASHBOARD = 'inventory_dashboard.view';

/**
 * Inventory dashboard — read-only aggregates behind the dashboard's Inventory
 * tab. Every endpoint takes the same filters (period / branch / comparison as
 * the Financial Center, plus warehouse, category, product and product type) and
 * is limited to the caller's branches through the warehouse. Stock values are
 * shown, so `stock.view` is required everywhere.
 */
@ApiTags('Inventory Dashboard')
@ApiBearerAuth('access-token')
@Controller('inventory-dashboard')
export class InventoryDashboardController {
  constructor(
    private readonly inventory: InventoryDashboardService,
    private readonly analysis: InventoryAnalysisService,
    private readonly health: InventoryHealthService,
    private readonly operations: InventoryOperationsService,
  ) {}

  @Get('overview')
  @RequirePermissions(INVENTORY_DASHBOARD, 'stock.view')
  @ApiOperation({
    summary:
      'مؤشرات المخزون: القيمة والاتجاه والكميات والنواقص والدوران والتوزيع حسب المخزن والفرع والتصنيف والنوع',
  })
  overview(
    @Query() q: InventoryDashboardQueryDto,
    @BranchScope() scope: BranchScopeType,
  ) {
    return this.inventory.overview(q, scope);
  }

  @Get('stock-levels')
  @RequirePermissions(INVENTORY_DASHBOARD, 'stock.view')
  @ApiOperation({
    summary:
      'أرصدة المخزون لكل صنف ومخزن الآن: المتاح والمحجوز والتكلفة والقيمة والحدود والحالة (صفحات، بحث، ترتيب)',
  })
  stockLevels(
    @Query() q: InventoryDashboardQueryDto,
    @BranchScope() scope: BranchScopeType,
  ) {
    return this.inventory.stockLevels(q, scope);
  }

  @Get('movements')
  @RequirePermissions(INVENTORY_DASHBOARD, 'stock.view')
  @ApiOperation({
    summary:
      'حركة المخزون: مؤشرات الوارد والصادر والأحداث والاتجاه وأكثر الأصناف حركة وحسب المخزن',
  })
  movements(
    @Query() q: InventoryDashboardQueryDto,
    @BranchScope() scope: BranchScopeType,
  ) {
    return this.analysis.movements(q, scope);
  }

  @Get('movements/log')
  @RequirePermissions(INVENTORY_DASHBOARD, 'stock.view')
  @ApiOperation({
    summary:
      'سجل الحركات بالرصيد الجاري ومستند المصدر (صفحات، بحث، تصفية بالحدث)',
  })
  movementLog(
    @Query() q: InventoryDashboardQueryDto,
    @BranchScope() scope: BranchScopeType,
  ) {
    return this.analysis.movementLog(q, scope);
  }

  @Get('valuation')
  @RequirePermissions(INVENTORY_DASHBOARD, 'stock.view')
  @ApiOperation({
    summary: 'تقييم المخزون حسب الصنف والمخزن والتصنيف والنوع مع تحليل ABC',
  })
  valuation(
    @Query() q: InventoryDashboardQueryDto,
    @BranchScope() scope: BranchScopeType,
  ) {
    return this.analysis.valuation(q, scope);
  }

  @Get('reconciliation')
  @RequirePermissions(
    INVENTORY_DASHBOARD,
    'stock.view',
    'financial_center.view',
  )
  @ApiOperation({
    summary: 'مطابقة قيمة المخزون وتكلفة المبيعات مع دفتر الأستاذ',
  })
  reconciliation(
    @Query() q: InventoryDashboardQueryDto,
    @BranchScope() scope: BranchScopeType,
  ) {
    return this.analysis.reconciliation(q, scope);
  }

  @Get('replenishment')
  @RequirePermissions(INVENTORY_DASHBOARD, 'stock.view')
  @ApiOperation({
    summary:
      'النواقص وإعادة الطلب: الأصناف تحت الحدود والكمية المقترحة (تقديرية)',
  })
  replenishment(
    @Query() q: InventoryDashboardQueryDto,
    @BranchScope() scope: BranchScopeType,
  ) {
    return this.health.replenishment(q, scope);
  }

  @Get('aging')
  @RequirePermissions(INVENTORY_DASHBOARD, 'stock.view')
  @ApiOperation({
    summary: 'أعمار المخزون: الشرائح والراكد والبطيء والزائد عن الحد الأقصى',
  })
  aging(
    @Query() q: InventoryDashboardQueryDto,
    @BranchScope() scope: BranchScopeType,
  ) {
    return this.health.aging(q, scope);
  }

  @Get('turnover')
  @RequirePermissions(INVENTORY_DASHBOARD, 'stock.view')
  @ApiOperation({
    summary: 'دوران المخزون وأيام البقاء والتغطية حسب الصنف والتصنيف والمخزن',
  })
  turnover(
    @Query() q: InventoryDashboardQueryDto,
    @BranchScope() scope: BranchScopeType,
  ) {
    return this.health.turnover(q, scope);
  }

  @Get('warehouses')
  @RequirePermissions(INVENTORY_DASHBOARD, 'stock.view')
  @ApiOperation({ summary: 'مقارنة المخازن وصحتها' })
  warehouses(
    @Query() q: InventoryDashboardQueryDto,
    @BranchScope() scope: BranchScopeType,
  ) {
    return this.health.warehouses(q, scope);
  }

  @Get('manufacturing')
  @RequirePermissions(INVENTORY_DASHBOARD, 'stock.view', 'manufacturing.view')
  @ApiOperation({
    summary:
      'مخزون التصنيع: الخامات والاستهلاك والاحتياجات والعجز والمنتج التام والأوامر المنتظرة',
  })
  manufacturing(
    @Query() q: InventoryDashboardQueryDto,
    @BranchScope() scope: BranchScopeType,
  ) {
    return this.operations.manufacturing(q, scope);
  }

  @Get('adjustments')
  @RequirePermissions(
    INVENTORY_DASHBOARD,
    'stock.view',
    'inventory_adjustments.view',
  )
  @ApiOperation({
    summary: 'تسويات المخزون: الزيادة والعجز حسب الفترة والمخزن والصنف',
  })
  adjustments(
    @Query() q: InventoryDashboardQueryDto,
    @BranchScope() scope: BranchScopeType,
  ) {
    return this.operations.adjustments(q, scope);
  }
}
