import { Controller, Get, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermissions } from '../permissions/decorators/require-permissions.decorator';
import { BranchScope } from '../auth/decorators/branch-scope.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import type { BranchScope as BranchScopeType } from '../../common/utils/branch-scope.util';
import { Product360QueryDto } from './dto/product-360-query.dto';
import { Product360Service } from './product-360.service';

/** Revenue / cost / profit figures follow the product income report's own permission. */
const canFinance = (u: AuthenticatedUser | undefined) => !!u?.isSuperAdmin || (u?.permissions ?? []).includes('report_product_income.view');

@ApiTags('Product 360')
@ApiBearerAuth('access-token')
@Controller('products/:id/360')
@RequirePermissions('product_360.view')
export class Product360Controller {
  constructor(private readonly service: Product360Service) {}

  @Get('overview')
  @ApiOperation({ summary: 'نظرة 360° على المنتج: البيانات، مؤشرات الكميات والمخزون والتصنيع، والإيراد والربح (لمن يملك صلاحية تقرير دخل المنتجات)' })
  overview(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() q: Product360QueryDto,
    @BranchScope() scope: BranchScopeType,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.overview(id, q, scope, canFinance(user));
  }

  @Get('stock')
  @ApiOperation({ summary: 'تحليل المخزون: الرصيد لكل مخزن وفرع، المحجوز والمتاح والقيمة، واتجاه الكمية والقيمة' })
  stock(@Param('id', ParseUUIDPipe) id: string, @Query() q: Product360QueryDto, @BranchScope() scope: BranchScopeType) {
    return this.service.stock(id, q, scope);
  }
}
