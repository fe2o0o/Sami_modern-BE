import { SetProductCostDto } from './dto/set-product-cost.dto';
import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { SalesInvoiceService } from './sales-invoice.service';
import { SalesInvoicePostingService } from './sales-invoice-posting.service';
import { CreateSalesInvoiceDto } from './dto/create-sales-invoice.dto';
import { UpdateSalesInvoiceDto } from './dto/update-sales-invoice.dto';
import { ReverseSalesInvoiceDto } from './dto/reverse-sales-invoice.dto';
import { QuickSaleDto } from './dto/quick-sale.dto';
import { PostSalesInvoiceDto } from './dto/post-sales-invoice.dto';
import { QuickSaleService } from './quick-sale.service';
import { SalesInvoiceQueryDto } from './dto/sales-invoice-query.dto';
import { ResponseMessage } from '../../common/decorators/response-message.decorator';
import { SalesNotifications } from '../notification/producers/sales.notifications';
import { ManufacturingNotifications } from '../notification/producers/manufacturing.notifications';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { BranchScope } from '../auth/decorators/branch-scope.decorator';
import { RequirePermissions } from '../permissions/decorators/require-permissions.decorator';

@ApiTags('Sales Invoices')
@ApiBearerAuth('access-token')
@Controller('sales/invoices')
export class SalesInvoiceController {
  constructor(
    private readonly service: SalesInvoiceService,
    private readonly posting: SalesInvoicePostingService,
    private readonly notify: SalesNotifications,
    private readonly mfgNotify: ManufacturingNotifications,
    private readonly quick: QuickSaleService,
  ) {}

  @Get('products')
  @RequirePermissions('sales_invoices.view')
  @ApiQuery({ name: 'warehouseId', required: false })
  @ApiOperation({ summary: 'منتجات البيع مع السعر والمتاح في المخزن' })
  products(@Query('warehouseId') warehouseId?: string) {
    return this.service.saleProducts(warehouseId);
  }

  @Post('products/:productId/cost')
  @RequirePermissions('sales_invoices.create')
  @ResponseMessage('تم تحديد تكلفة المنتج')
  @ApiOperation({ summary: 'تحديد تكلفة منتج ليس له أي تكلفة (من شاشة الفاتورة) — لا يعدّل تكلفة موجودة' })
  setProductCost(@Param('productId', ParseUUIDPipe) productId: string, @Body() dto: SetProductCostDto) {
    return this.service.setMissingCost(productId, dto.costPrice);
  }

  @Get('summary')
  @RequirePermissions('sales_invoices.view')
  @ApiOperation({ summary: 'تحليل فواتير المبيعات حسب نفس فلاتر القائمة' })
  summary(@Query() query: SalesInvoiceQueryDto, @BranchScope() branchScope: string[] | null) {
    return this.service.summary(query, branchScope);
  }

  @Get()
  @RequirePermissions('sales_invoices.view')
  @ApiOperation({ summary: 'عرض فواتير المبيعات مع الترقيم والفلاتر' })
  findAll(@Query() query: SalesInvoiceQueryDto, @BranchScope() branchScope: string[] | null) {
    return this.service.findAll(query, branchScope);
  }

  @Get(':id')
  @RequirePermissions('sales_invoices.view')
  @ApiOperation({ summary: 'عرض تفاصيل فاتورة مبيعات' })
  findOne(@Param('id', ParseUUIDPipe) id: string, @BranchScope() branchScope: string[] | null) {
    return this.service.findOneDetailed(id, branchScope);
  }

  @Post('quick')
  @RequirePermissions('sales_invoices.create', 'sales_invoices.post')
  @ResponseMessage('تم ترحيل فاتورة البيع السريع بنجاح')
  @ApiOperation({ summary: 'بيع سريع: فاتورة نقدية من المخزن لعميل غير مسجّل — تُنشأ وتُرحّل مباشرة' })
  quickSale(
    @Body() dto: QuickSaleDto,
    @CurrentUser('userId') actorId: string,
    @BranchScope() branchScope: string[] | null,
  ) {
    return this.quick.createAndPost(dto, actorId, branchScope).then((r) => (this.notify.salesInvoicePosted(r.id, actorId), r));
  }

  @Post('quick/draft')
  @RequirePermissions('sales_invoices.create')
  @ResponseMessage('تم حفظ مسودة البيع السريع')
  @ApiOperation({ summary: 'بيع سريع: حفظ كمسودة (بدون ترحيل) — تُرحّل لاحقاً من صفحة الفاتورة' })
  quickSaleDraft(
    @Body() dto: QuickSaleDto,
    @CurrentUser('userId') actorId: string,
    @BranchScope() branchScope: string[] | null,
  ) {
    return this.quick.createDraft(dto, actorId, branchScope);
  }

  @Put('quick/:id')
  @RequirePermissions('sales_invoices.edit')
  @ResponseMessage('تم حفظ مسودة البيع السريع')
  @ApiOperation({ summary: 'بيع سريع: تعديل مسودة (من نافذة البيع السريع)' })
  quickSaleUpdate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: QuickSaleDto,
    @CurrentUser('userId') actorId: string,
    @BranchScope() branchScope: string[] | null,
  ) {
    return this.quick.updateDraft(id, dto, actorId, branchScope);
  }

  @Post('quick/:id/post')
  @RequirePermissions('sales_invoices.edit', 'sales_invoices.post')
  @ResponseMessage('تم ترحيل فاتورة البيع السريع بنجاح')
  @ApiOperation({ summary: 'بيع سريع: حفظ المسودة المعدّلة وترحيلها (صرف من المخزن — بدون إذن تسليم)' })
  quickSaleUpdateAndPost(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: QuickSaleDto,
    @CurrentUser('userId') actorId: string,
    @BranchScope() branchScope: string[] | null,
  ) {
    return this.quick.updateAndPost(id, dto, actorId, branchScope).then((r) => (this.notify.salesInvoicePosted(id, actorId), r));
  }

  @Post()
  @RequirePermissions('sales_invoices.create')
  @ResponseMessage('تم حفظ فاتورة المبيعات كمسودة بنجاح')
  @ApiOperation({ summary: 'إنشاء فاتورة مبيعات (مسودة)' })
  create(
    @Body() dto: CreateSalesInvoiceDto,
    @CurrentUser('userId') actorId: string,
    @BranchScope() branchScope: string[] | null,
  ) {
    return this.service.create(dto, actorId, branchScope);
  }

  @Put(':id')
  @RequirePermissions('sales_invoices.edit')
  @ResponseMessage('تم تحديث فاتورة المبيعات بنجاح')
  @ApiOperation({ summary: 'تعديل فاتورة مبيعات (مسودة)' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateSalesInvoiceDto,
    @CurrentUser('userId') actorId: string,
    @BranchScope() branchScope: string[] | null,
  ) {
    return this.service.update(id, dto, actorId, branchScope);
  }

  @Delete(':id')
  @RequirePermissions('sales_invoices.delete')
  @ResponseMessage('تم حذف فاتورة المبيعات بنجاح')
  @ApiOperation({ summary: 'حذف فاتورة مبيعات (مسودة فقط)' })
  remove(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('userId') actorId: string,
    @BranchScope() branchScope: string[] | null,
  ) {
    return this.service.remove(id, actorId, branchScope);
  }

  @Get(':id/stock-check')
  @RequirePermissions('sales_invoices.post')
  @ApiOperation({ summary: 'أصناف المسودة التي تتجاوز المتاح في المخزن (قبل الترحيل)' })
  stockCheck(@Param('id', ParseUUIDPipe) id: string, @BranchScope() branchScope: string[] | null) {
    return this.posting.stockCheck(id, branchScope);
  }

  @Post(':id/post')
  @RequirePermissions('sales_invoices.post')
  @ResponseMessage('تم ترحيل فاتورة المبيعات بنجاح')
  @ApiOperation({ summary: 'ترحيل فاتورة المبيعات (مخزون + عميل + قيد)' })
  post(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('userId') actorId: string,
    @BranchScope() branchScope: string[] | null,
    @Body() dto: PostSalesInvoiceDto = {},
  ) {
    return this.posting.post(id, actorId, branchScope, { allowOversell: dto?.allowOversell === true }).then((r) => {
      this.notify.salesInvoicePosted(id, actorId);
      this.mfgNotify.createdFromInvoice(id, { userId: actorId });
      return r;
    });
  }

  @Get(':id/reversal-impact')
  @RequirePermissions('sales_invoices.reverse')
  @ApiOperation({ summary: 'ما الذي سيتأثر بعكس الفاتورة (تسليم، أوامر تصنيع، مردودات)' })
  reversalImpact(@Param('id', ParseUUIDPipe) id: string, @BranchScope() branchScope: string[] | null) {
    return this.posting.reversalImpact(id, branchScope);
  }

  @Post(':id/reverse')
  @RequirePermissions('sales_invoices.reverse')
  @ResponseMessage('تم عكس فاتورة المبيعات بنجاح')
  @ApiOperation({ summary: 'عكس فاتورة مبيعات مُرحّلة' })
  reverse(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReverseSalesInvoiceDto,
    @CurrentUser('userId') actorId: string,
    @BranchScope() branchScope: string[] | null,
  ) {
    return this.posting.reverse(id, dto, actorId, branchScope).then((r) => (this.notify.salesInvoiceReversed(id, actorId), r));
  }
}
