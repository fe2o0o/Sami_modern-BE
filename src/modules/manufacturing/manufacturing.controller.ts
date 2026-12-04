import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ManufacturingService } from './manufacturing.service';
import { ManufacturingProductionService } from './manufacturing-production.service';
import { CreateManufacturingOrderDto } from './dto/create-manufacturing-order.dto';
import {
  UpdateManufacturingOrderDto,
  UpdateManufacturingStatusDto,
} from './dto/update-manufacturing-order.dto';
import { ProduceManufacturingOrderDto, ReverseProductionDto } from './dto/produce-manufacturing-order.dto';
import { ManufacturingOrderQueryDto } from './dto/manufacturing-order-query.dto';
import { ManufacturingOrderStatus } from './enums/manufacturing.enum';
import { ResponseMessage } from '../../common/decorators/response-message.decorator';
import { ManufacturingNotifications } from '../notification/producers/manufacturing.notifications';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { BranchScope } from '../auth/decorators/branch-scope.decorator';
import { RequirePermissions } from '../permissions/decorators/require-permissions.decorator';

@ApiTags('Manufacturing')
@ApiBearerAuth('access-token')
@Controller('manufacturing/orders')
export class ManufacturingController {
  constructor(
    private readonly service: ManufacturingService,
    private readonly production: ManufacturingProductionService,
    private readonly notify: ManufacturingNotifications,
  ) {}

  @Get()
  @RequirePermissions('manufacturing.view')
  @ApiOperation({ summary: 'عرض أوامر التصنيع مع الترقيم والفلاتر' })
  findAll(@Query() query: ManufacturingOrderQueryDto, @BranchScope() branchScope: string[] | null) {
    return this.service.findAll(query, branchScope);
  }

  @Get('summary')
  @RequirePermissions('manufacturing.view')
  @ApiOperation({ summary: 'تحليل أوامر التصنيع حسب نفس فلاتر القائمة' })
  summary(@Query() query: ManufacturingOrderQueryDto, @BranchScope() branchScope: string[] | null) {
    return this.service.summary(query, branchScope);
  }

  @Get('by-supplier/:supplierId')
  @RequirePermissions('manufacturing.view')
  @ApiOperation({ summary: 'كشف أوامر التصنيع لمورّد (مصنع): المفتوح والمتأخر والمُنتج والرسوم' })
  bySupplier(@Param('supplierId', ParseUUIDPipe) supplierId: string, @BranchScope() branchScope: string[] | null) {
    return this.service.bySupplier(supplierId, branchScope);
  }

  @Get(':id')
  @RequirePermissions('manufacturing.view')
  @ApiOperation({ summary: 'تفاصيل أمر تصنيع' })
  findOne(@Param('id', ParseUUIDPipe) id: string, @BranchScope() branchScope: string[] | null) {
    return this.service.findOneDetailed(id, branchScope);
  }

  @Post()
  @RequirePermissions('manufacturing.create')
  @ResponseMessage('تم إنشاء أمر التصنيع بنجاح')
  @ApiOperation({ summary: 'إنشاء أمر تصنيع (طلب إنتاج)' })
  create(
    @Body() dto: CreateManufacturingOrderDto,
    @CurrentUser('userId') actorId: string,
    @BranchScope() branchScope: string[] | null,
  ) {
    return this.service.create(dto, actorId, branchScope).then((r) => (this.notify.created(r.id, { userId: actorId }), r));
  }

  @Put(':id')
  @RequirePermissions('manufacturing.edit')
  @ResponseMessage('تم تحديث أمر التصنيع بنجاح')
  @ApiOperation({ summary: 'تعديل أمر تصنيع' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateManufacturingOrderDto,
    @CurrentUser('userId') actorId: string,
    @BranchScope() branchScope: string[] | null,
  ) {
    return this.service.update(id, dto, actorId, branchScope);
  }

  @Patch(':id/status')
  @RequirePermissions('manufacturing.edit')
  @ResponseMessage('تم تحديث حالة أمر التصنيع بنجاح')
  @ApiOperation({ summary: 'تغيير حالة أمر التصنيع' })
  setStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateManufacturingStatusDto,
    @CurrentUser('userId') actorId: string,
    @BranchScope() branchScope: string[] | null,
  ) {
    // Starting books the fee to the supplier; cancelling reverses it — both post.
    if (dto.status === ManufacturingOrderStatus.IN_PROGRESS) {
      return this.production.start(id, actorId, branchScope).then((r) => (this.notify.started(id, { userId: actorId }), r));
    }
    if (dto.status === ManufacturingOrderStatus.CANCELLED) {
      return this.production
        .cancel(id, actorId, branchScope, dto.materialWarehouseId ?? null)
        .then((r) => (this.notify.cancelled(id, { userId: actorId }), r));
    }
    return this.service.setStatus(id, dto.status, actorId);
  }

  @Post(':id/produce')
  @RequirePermissions('manufacturing.edit')
  @ResponseMessage('تم تنفيذ الإنتاج بنجاح')
  @ApiOperation({ summary: 'تنفيذ الإنتاج: استهلاك المكوّنات وإنتاج المنتج في المخزون' })
  produce(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ProduceManufacturingOrderDto,
    @CurrentUser('userId') actorId: string,
    @BranchScope() branchScope: string[] | null,
  ) {
    return this.production.produce(id, dto, actorId, branchScope).then((r) => (this.notify.produced(id, { userId: actorId }), r));
  }

  @Post(':id/reverse-production')
  @RequirePermissions('manufacturing.reverse')
  @ResponseMessage('تم عكس الإنتاج وإلغاء أمر التصنيع')
  @ApiOperation({ summary: 'عكس الإنتاج: إخراج المنتج من المخزن، إرجاع المكوّنات، عكس القيود والرسوم، ثم إلغاء الأمر' })
  reverseProduction(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReverseProductionDto,
    @CurrentUser('userId') actorId: string,
    @BranchScope() branchScope: string[] | null,
  ) {
    return this.production
      .reverseProduction(id, dto, actorId, branchScope)
      .then((r) => (this.notify.productionReversed(id, dto.reason, { userId: actorId }), r));
  }

  @Delete(':id')
  @RequirePermissions('manufacturing.delete')
  @ResponseMessage('تم حذف أمر التصنيع بنجاح')
  @ApiOperation({ summary: 'حذف أمر تصنيع (جديد فقط)' })
  remove(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('userId') actorId: string,
    @BranchScope() branchScope: string[] | null,
  ) {
    return this.service.remove(id, actorId, branchScope);
  }
}
