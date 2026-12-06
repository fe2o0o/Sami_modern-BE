import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Query, Res, UploadedFiles, UseInterceptors } from '@nestjs/common';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { ResponseMessage } from '../../common/decorators/response-message.decorator';
import { BranchScope } from '../auth/decorators/branch-scope.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { RequirePermissions } from '../permissions/decorators/require-permissions.decorator';
import { CancelContractDto, ContractQueryDto, CreateContractDto, ReopenContractDto, SaveDesignDto, SaveSketchDto, SaveSpecDto, UpdateContractDto } from './dto/sales-contract.dto';
import { MAX_SKETCH_BYTES, SalesContractService } from './sales-contract.service';
import type { UploadedSketchFile } from './sales-contract.service';

/** Stream a private file inline with a UTF-8 file name. */
function sendFile(res: Response, file: { path: string; mimeType: string; fileName: string }): void {
  res.setHeader('Content-Type', file.mimeType);
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(file.fileName)}`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.sendFile(file.path);
}

@ApiTags('Sales Contracts')
@ApiBearerAuth('access-token')
@Controller('sales/contracts')
export class SalesContractController {
  constructor(private readonly service: SalesContractService) {}

  @Get('templates')
  @RequirePermissions('contracts.view')
  @ApiOperation({ summary: 'قوالب المواصفات النشطة بحقولها' })
  templates() {
    return this.service.templates();
  }

  @Get('contractable/:invoiceId')
  @RequirePermissions('contracts.create')
  @ApiOperation({ summary: 'أصناف التصنيع في الفاتورة والكميات المتاحة للتعاقد' })
  contractable(@Param('invoiceId', ParseUUIDPipe) invoiceId: string, @BranchScope() scope: string[] | null) {
    return this.service.contractable(invoiceId, scope);
  }

  @Get()
  @RequirePermissions('contracts.view')
  @ApiOperation({ summary: 'قائمة العقود' })
  findAll(@Query() q: ContractQueryDto, @BranchScope() scope: string[] | null) {
    return this.service.findAll(q, scope);
  }

  @Get(':id')
  @RequirePermissions('contracts.view')
  @ApiOperation({ summary: 'تفاصيل العقد' })
  findOne(@Param('id', ParseUUIDPipe) id: string, @BranchScope() scope: string[] | null) {
    return this.service.findOne(id, scope);
  }

  @Post()
  @RequirePermissions('contracts.create')
  @ResponseMessage('تم إنشاء العقد')
  @ApiOperation({ summary: 'إنشاء عقد (مسودة) من فاتورة مبيعات مُرحّلة' })
  create(@Body() dto: CreateContractDto, @CurrentUser('userId') actorId: string, @BranchScope() scope: string[] | null) {
    return this.service.create(dto, actorId, scope);
  }

  @Patch(':id')
  @RequirePermissions('contracts.edit')
  @ResponseMessage('تم حفظ بيانات العقد')
  @ApiOperation({ summary: 'تعديل رأس العقد (مسودة)' })
  update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateContractDto, @CurrentUser('userId') actorId: string, @BranchScope() scope: string[] | null) {
    return this.service.update(id, dto, actorId, scope);
  }

  @Put(':id/items/:itemId/spec')
  @RequirePermissions('contracts.edit')
  @ResponseMessage('تم حفظ المواصفات')
  @ApiOperation({ summary: 'حفظ مواصفات صنف في العقد (مسودة)' })
  saveSpec(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() dto: SaveSpecDto,
    @CurrentUser('userId') actorId: string,
    @BranchScope() scope: string[] | null,
  ) {
    return this.service.saveSpec(id, itemId, dto, actorId, scope);
  }

  @Put(':id/items/:itemId/design')
  @RequirePermissions('contracts.edit')
  @ResponseMessage('تم حفظ التصميم')
  @ApiOperation({ summary: 'نوع التصميم: نفس صور المنتج (وأي الصور) أم تصميم مخصص' })
  saveDesign(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() dto: SaveDesignDto,
    @CurrentUser('userId') actorId: string,
    @BranchScope() scope: string[] | null,
  ) {
    return this.service.saveDesign(id, itemId, dto, actorId, scope);
  }

  @Get(':id/items/:itemId/sketch')
  @RequirePermissions('contracts.view')
  @ApiOperation({ summary: 'رسم الصنف (بيانات المحرر)' })
  getSketch(@Param('id', ParseUUIDPipe) id: string, @Param('itemId', ParseUUIDPipe) itemId: string, @BranchScope() scope: string[] | null) {
    return this.service.getSketch(id, itemId, scope);
  }

  @Put(':id/items/:itemId/sketch')
  @RequirePermissions('contracts.edit')
  @ResponseMessage('تم حفظ الرسم')
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'حفظ رسم الصنف: canvas (JSON) + preview (PNG)' })
  @UseInterceptors(
    FileFieldsInterceptor([{ name: 'canvas', maxCount: 1 }, { name: 'preview', maxCount: 1 }], { limits: { fileSize: MAX_SKETCH_BYTES, files: 2 } }),
  )
  saveSketch(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @UploadedFiles() files: { canvas?: UploadedSketchFile[]; preview?: UploadedSketchFile[] },
    @Body() dto: SaveSketchDto,
    @CurrentUser('userId') actorId: string,
    @BranchScope() scope: string[] | null,
  ) {
    return this.service.saveSketch(id, itemId, { canvas: files?.canvas?.[0], preview: files?.preview?.[0] }, dto, actorId, scope);
  }

  @Get(':id/items/:itemId/sketch/preview')
  @RequirePermissions('contracts.view')
  async sketchPreview(@Param('id', ParseUUIDPipe) id: string, @Param('itemId', ParseUUIDPipe) itemId: string, @BranchScope() scope: string[] | null, @Res() res: Response) {
    sendFile(res, await this.service.sketchPreview(id, itemId, scope));
  }

  @Get(':id/items/:itemId/images/:imageId')
  @RequirePermissions('contracts.view')
  async itemImage(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Param('imageId', ParseUUIDPipe) imageId: string,
    @BranchScope() scope: string[] | null,
    @Res() res: Response,
  ) {
    sendFile(res, await this.service.itemImage(id, itemId, imageId, scope));
  }

  @Post(':id/confirm')
  @HttpCode(200)
  @RequirePermissions('contracts.confirm')
  @ResponseMessage('تم اعتماد العقد')
  @ApiOperation({ summary: 'اعتماد العقد — تثبيت المواصفات والتصميم' })
  confirm(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('userId') actorId: string, @BranchScope() scope: string[] | null) {
    return this.service.confirm(id, actorId, scope);
  }

  @Post(':id/reopen')
  @HttpCode(200)
  @RequirePermissions('contracts.confirm')
  @ResponseMessage('تمت إعادة فتح العقد للتعديل')
  @ApiOperation({ summary: 'إعادة فتح عقد معتمد للتعديل (نسخة مواصفات جديدة)' })
  reopen(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ReopenContractDto, @CurrentUser('userId') actorId: string, @BranchScope() scope: string[] | null) {
    return this.service.reopen(id, dto, actorId, scope);
  }

  @Post(':id/printed')
  @HttpCode(200)
  @RequirePermissions('contracts.print')
  @ApiOperation({ summary: 'تسجيل طباعة / حفظ PDF في سجل العقد' })
  printed(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('userId') actorId: string, @BranchScope() scope: string[] | null) {
    return this.service.printed(id, actorId, scope);
  }

  @Post(':id/cancel')
  @RequirePermissions('contracts.cancel')
  @ResponseMessage('تم إلغاء العقد')
  @ApiOperation({ summary: 'إلغاء عقد لم يُؤكَّد — لا يؤثر على الفاتورة أو التصنيع' })
  cancel(@Param('id', ParseUUIDPipe) id: string, @Body() dto: CancelContractDto, @CurrentUser('userId') actorId: string, @BranchScope() scope: string[] | null) {
    return this.service.cancel(id, dto, actorId, scope);
  }
}
