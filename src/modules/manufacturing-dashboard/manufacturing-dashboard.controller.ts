import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermissions } from '../permissions/decorators/require-permissions.decorator';
import { BranchScope } from '../auth/decorators/branch-scope.decorator';
import type { BranchScope as BranchScopeType } from '../../common/utils/branch-scope.util';
import { ManufacturingDashboardQueryDto } from './dto/manufacturing-dashboard-query.dto';
import { ManufacturingDashboardService } from './manufacturing-dashboard.service';

/**
 * Manufacturing dashboard — read-only aggregates behind the dashboard's
 * Manufacturing tab. Every endpoint takes the same filters (period / branch /
 * comparison as the Financial Center, plus the warehouse) and is limited to the
 * caller's branches through the order's branch. Needs `manufacturing.view`.
 */
@ApiTags('Manufacturing Dashboard')
@ApiBearerAuth('access-token')
@Controller('manufacturing-dashboard')
export class ManufacturingDashboardController {
  constructor(private readonly service: ManufacturingDashboardService) {}

  @Get('overview')
  @RequirePermissions('manufacturing.view')
  @ApiOperation({ summary: 'مؤشرات التصنيع: الأوامر والإنتاج والتكلفة الفعلية والاتجاه والحالات والكفاءة والمتأخرات ودورة الإنتاج' })
  overview(@Query() q: ManufacturingDashboardQueryDto, @BranchScope() scope: BranchScopeType) {
    return this.service.overview(q, scope);
  }

  @Get('orders')
  @RequirePermissions('manufacturing.view')
  @ApiOperation({ summary: 'أوامر التصنيع في الفترة (صفحات، بحث، ترتيب، حالة) مع الكميات والتواريخ والتكلفة' })
  orders(@Query() q: ManufacturingDashboardQueryDto, @BranchScope() scope: BranchScopeType) {
    return this.service.orders(q, scope);
  }

  @Get('products')
  @RequirePermissions('manufacturing.view')
  @ApiOperation({ summary: 'الأصناف المصنّعة: الأوامر والكميات المخططة والمنتجة والتكلفة الفعلية' })
  products(@Query() q: ManufacturingDashboardQueryDto, @BranchScope() scope: BranchScopeType) {
    return this.service.products(q, scope);
  }

  @Get('costs')
  @RequirePermissions('manufacturing.view')
  @ApiOperation({ summary: 'توزيع التكلفة الفعلية للإنتاج وأعلى الأوامر تكلفة' })
  costs(@Query() q: ManufacturingDashboardQueryDto, @BranchScope() scope: BranchScopeType) {
    return this.service.costs(q, scope);
  }

  @Get('materials')
  @RequirePermissions('manufacturing.view')
  @ApiOperation({ summary: 'استهلاك الخامات في الإنتاج من حركات المخزون، مع الرصيد الحالي' })
  materials(@Query() q: ManufacturingDashboardQueryDto, @BranchScope() scope: BranchScopeType) {
    return this.service.materials(q, scope);
  }

  @Get('partners')
  @RequirePermissions('manufacturing.view')
  @ApiOperation({ summary: 'أداء المصانع (الموردين) والتصنيع الداخلي ومراحل الإنتاج' })
  partners(@Query() q: ManufacturingDashboardQueryDto, @BranchScope() scope: BranchScopeType) {
    return this.service.partners(q, scope);
  }
}
