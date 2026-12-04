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
import { IsDateString } from 'class-validator';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { SalesDeliveryService } from './sales-delivery.service';
import { SalesDeliveryPostingService } from './sales-delivery-posting.service';
import { CreateSalesDeliveryDto } from './dto/create-sales-delivery.dto';
import { UpdateSalesDeliveryDto } from './dto/update-sales-delivery.dto';
import { SalesDeliveryQueryDto } from './dto/sales-delivery-query.dto';
import { ReverseSalesDeliveryDto } from './dto/reverse-sales-delivery.dto';
import { CancelLineDto, ConfirmLineDto, ReverseLineDto } from './dto/confirm-line.dto';
import { ResponseMessage } from '../../common/decorators/response-message.decorator';
import { SalesNotifications } from '../notification/producers/sales.notifications';
import { ManufacturingNotifications } from '../notification/producers/manufacturing.notifications';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { BranchScope } from '../auth/decorators/branch-scope.decorator';
import { RequirePermissions } from '../permissions/decorators/require-permissions.decorator';

class ExpectedDateDto {
  @IsDateString({}, { message: 'تاريخ التسليم المتوقّع غير صحيح' })
  expectedDeliveryDate!: string;
}

@ApiTags('Sales Deliveries')
@ApiBearerAuth('access-token')
@Controller('sales/deliveries')
export class SalesDeliveryController {
  constructor(
    private readonly service: SalesDeliveryService,
    private readonly posting: SalesDeliveryPostingService,
    private readonly notify: SalesNotifications,
    private readonly mfgNotify: ManufacturingNotifications,
  ) {}

  @Get('deliverable/:invoiceId')
  @RequirePermissions('sales_deliveries.view')
  @ApiOperation({ summary: 'أصناف فاتورة قابلة للتسليم (المطلوب − المُسلَّم)' })
  deliverable(@Param('invoiceId', ParseUUIDPipe) invoiceId: string) {
    return this.service.deliverableItems(invoiceId);
  }

  @Get()
  @RequirePermissions('sales_deliveries.view')
  @ApiOperation({ summary: 'عرض أذون التسليم مع الترقيم والفلاتر' })
  findAll(@Query() query: SalesDeliveryQueryDto, @BranchScope() branchScope: string[] | null) {
    return this.service.findAll(query, branchScope);
  }

  @Get('summary')
  @RequirePermissions('sales_deliveries.view')
  @ApiOperation({ summary: 'بطاقات تحليل أذون التسليم حسب نفس فلاتر القائمة' })
  summary(@Query() query: SalesDeliveryQueryDto, @BranchScope() branchScope: string[] | null) {
    return this.service.summary(query, branchScope);
  }

  @Get(':id')
  @RequirePermissions('sales_deliveries.view')
  @ApiOperation({ summary: 'تفاصيل إذن تسليم' })
  findOne(@Param('id', ParseUUIDPipe) id: string, @BranchScope() branchScope: string[] | null) {
    return this.service.findOneDetailed(id, branchScope);
  }

  @Post()
  @RequirePermissions('sales_deliveries.create')
  @ResponseMessage('تم حفظ إذن التسليم كمسودة بنجاح')
  @ApiOperation({ summary: 'إنشاء إذن تسليم (مسودة)' })
  create(@Body() dto: CreateSalesDeliveryDto, @CurrentUser('userId') actorId: string) {
    return this.service.create(dto, actorId);
  }

  @Put(':id')
  @RequirePermissions('sales_deliveries.edit')
  @ResponseMessage('تم تحديث إذن التسليم بنجاح')
  @ApiOperation({ summary: 'تعديل إذن تسليم (مسودة)' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateSalesDeliveryDto,
    @CurrentUser('userId') actorId: string,
  ) {
    return this.service.update(id, dto, actorId);
  }

  @Delete(':id')
  @RequirePermissions('sales_deliveries.delete')
  @ResponseMessage('تم حذف إذن التسليم بنجاح')
  @ApiOperation({ summary: 'حذف إذن تسليم (مسودة فقط)' })
  remove(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('userId') actorId: string) {
    return this.service.remove(id, actorId);
  }

  @Post(':id/post')
  @RequirePermissions('sales_deliveries.post')
  @ResponseMessage('تم ترحيل إذن التسليم بنجاح')
  @ApiOperation({ summary: 'ترحيل إذن التسليم (صرف مخزون + تكلفة مبيعات)' })
  post(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('userId') actorId: string,
    @BranchScope() branchScope: string[] | null,
  ) {
    return this.posting.post(id, actorId, branchScope).then((r) => (this.notify.deliveryConfirmed(id, null, actorId), r));
  }

  @Patch(':id/expected-date')
  @RequirePermissions('sales_deliveries.edit')
  @ResponseMessage('تم تحديث تاريخ التسليم المتوقّع')
  @ApiOperation({ summary: 'تحديد تاريخ التسليم المتوقّع للإذن' })
  async setExpectedDate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ExpectedDateDto,
    @CurrentUser('userId') actorId: string,
    @BranchScope() branchScope: string[] | null,
  ) {
    const before = await this.notify.deliveryExpectedDate(id);
    const r = await this.service.setExpectedDate(id, dto.expectedDeliveryDate, actorId, branchScope);
    this.notify.deliveryDateChanged(id, before, actorId);
    return r;
  }

  @Post(':id/items/:itemId/confirm')
  @RequirePermissions('sales_deliveries.post')
  @ResponseMessage('تم تأكيد تسليم الصنف بنجاح')
  @ApiOperation({ summary: 'تأكيد تسليم سطر (صرف مخزون + تكلفة بتاريخ التسليم الفعلي)' })
  confirmLine(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() dto: ConfirmLineDto,
    @CurrentUser('userId') actorId: string,
    @BranchScope() branchScope: string[] | null,
  ) {
    return this.posting
      .confirmLine(id, itemId, dto.quantity, dto.actualDeliveryDate, actorId, branchScope, dto.fromWarehouseId)
      .then((r) => (this.notify.deliveryConfirmed(id, itemId, actorId, dto.fromWarehouseId), r));
  }

  @Post(':id/items/:itemId/cancel')
  @RequirePermissions('sales_deliveries.post', 'sales_returns.create', 'sales_returns.post')
  @ResponseMessage('تم إلغاء الصنف وإصدار مردود بقيمته للعميل')
  @ApiOperation({ summary: 'إلغاء سطر تصنيع لم يعد مطلوباً (مردود مُرحّل بالكمية المتبقية + إغلاق السطر)' })
  cancelLine(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() dto: CancelLineDto,
    @CurrentUser('userId') actorId: string,
    @BranchScope() branchScope: string[] | null,
  ) {
    return this.posting
      .cancelLine(id, itemId, { returnDate: dto.returnDate, reason: dto.reason ?? null }, actorId, branchScope)
      .then((r) => (this.notify.deliveryLineCancelled(id, itemId, dto.reason, actorId), r));
  }

  @Post(':id/items/:itemId/manufacturing-order')
  @RequirePermissions('sales_deliveries.post', 'manufacturing.create')
  @ResponseMessage('تم إنشاء أمر تصنيع جديد للسطر')
  @ApiOperation({ summary: 'إنشاء أمر تصنيع جديد لسطر تصنيع أُلغي/حُذف أمره (للكمية المتبقية)' })
  recreateManufacturingOrder(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @CurrentUser('userId') actorId: string,
    @BranchScope() branchScope: string[] | null,
  ) {
    return this.posting
      .recreateManufacturingOrder(id, itemId, actorId, branchScope)
      .then((r) => (this.mfgNotify.createdFromDeliveryItem(itemId, { userId: actorId }), r));
  }

  @Post(':id/items/:itemId/reverse')
  @RequirePermissions('sales_deliveries.reverse')
  @ResponseMessage('تم عكس تسليم الصنف بنجاح')
  @ApiOperation({ summary: 'عكس تسليم سطر' })
  reverseLine(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() dto: ReverseLineDto,
    @CurrentUser('userId') actorId: string,
    @BranchScope() branchScope: string[] | null,
  ) {
    return this.posting.reverseLine(id, itemId, dto.reversalDate, actorId, branchScope).then((r) => (this.notify.deliveryReversed(id, itemId, actorId), r));
  }

  @Post(':id/reverse')
  @RequirePermissions('sales_deliveries.reverse')
  @ResponseMessage('تم عكس إذن التسليم بنجاح')
  @ApiOperation({ summary: 'عكس إذن تسليم مُرحّل' })
  reverse(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReverseSalesDeliveryDto,
    @CurrentUser('userId') actorId: string,
    @BranchScope() branchScope: string[] | null,
  ) {
    return this.posting.reverse(id, dto, actorId, branchScope).then((r) => (this.notify.deliveryReversed(id, null, actorId), r));
  }
}
