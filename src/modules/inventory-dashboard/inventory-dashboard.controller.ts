import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermissions } from '../permissions/decorators/require-permissions.decorator';
import { BranchScope } from '../auth/decorators/branch-scope.decorator';
import type { BranchScope as BranchScopeType } from '../../common/utils/branch-scope.util';
import { InventoryDashboardQueryDto } from './dto/inventory-dashboard-query.dto';
import { InventoryDashboardService } from './inventory-dashboard.service';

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
  constructor(private readonly inventory: InventoryDashboardService) {}

  @Get('overview')
  @RequirePermissions('stock.view')
  @ApiOperation({ summary: 'مؤشرات المخزون: القيمة والاتجاه والكميات والنواقص والدوران والتوزيع حسب المخزن والفرع والتصنيف والنوع' })
  overview(@Query() q: InventoryDashboardQueryDto, @BranchScope() scope: BranchScopeType) {
    return this.inventory.overview(q, scope);
  }

  @Get('stock-levels')
  @RequirePermissions('stock.view')
  @ApiOperation({ summary: 'أرصدة المخزون لكل صنف ومخزن الآن: المتاح والمحجوز والتكلفة والقيمة والحدود والحالة (صفحات، بحث، ترتيب)' })
  stockLevels(@Query() q: InventoryDashboardQueryDto, @BranchScope() scope: BranchScopeType) {
    return this.inventory.stockLevels(q, scope);
  }
}
