import { Body, Controller, ForbiddenException, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Query, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { EXCEL_UPLOAD_OPTIONS } from '../../common/excel/excel-upload.options';
import { sendXlsx } from '../../common/excel/excel-download.util';
import type { UploadedExcel } from '../../common/excel/excel.types';
import { StockAuditExcelService } from './stock-audit-excel.service';
import { StockAuditNotifications } from '../notification/producers/stock-audit.notifications';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ResponseMessage } from '../../common/decorators/response-message.decorator';
import { BranchScope } from '../auth/decorators/branch-scope.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import { RequirePermissions } from '../permissions/decorators/require-permissions.decorator';
import { AuditActor, StockAuditService } from './stock-audit.service';
import { StockAuditEntrySource } from './stock-audit.enum';
import {
  AddAuditWarehousesDto,
  ApproveSheetDto,
  AssignEmployeesDto,
  CancelDto,
  CreateStockAuditDto,
  ReturnSheetDto,
  ReverseSheetDto,
  SaveCountsDto,
  SaveReasonsDto,
  StockAuditQueryDto,
  SubmitSheetDto,
  UpdateAuditBranchDto,
  UpdateSheetDto,
  UpdateStockAuditDto,
} from './dto/stock-audit.dto';

const has = (u: AuthenticatedUser, key: string) => u.isSuperAdmin || u.permissions.includes(`stock_audits.${key}`);

/** «جرد المخزون» in the ERP: audits → branch parts → warehouse sheets. */
@ApiTags('Stock Audits')
@ApiBearerAuth('access-token')
@Controller('stock-audits')
export class StockAuditController {
  constructor(
    private readonly service: StockAuditService,
    private readonly excel: StockAuditExcelService,
    private readonly notify: StockAuditNotifications,
  ) {}

  private async actor(user: AuthenticatedUser, scope: string[] | null): Promise<AuditActor> {
    return {
      userId: user.userId,
      employeeId: await this.service.employeeOfUser(user.userId),
      source: StockAuditEntrySource.ERP,
      scope,
      canManage: has(user, 'manage'),
      seeSystem: has(user, 'approve') || has(user, 'manage'),
      isSuperAdmin: user.isSuperAdmin,
    };
  }

  // ── options ──
  @Get('options/warehouses')
  @RequirePermissions('stock_audits.manage')
  @ApiOperation({ summary: 'المخازن المتاحة للجرد (مع الورقة المفتوحة إن وُجدت)' })
  warehouseOptions(@BranchScope() scope: string[] | null) {
    return this.service.warehouseOptions(scope);
  }

  @Get('options/employees')
  @RequirePermissions('stock_audits.manage')
  @ApiOperation({ summary: 'الموظفون الذين يمكن تكليفهم بفرع' })
  employeeOptions(@Query('branchId') branchId: string | undefined, @BranchScope() scope: string[] | null) {
    return this.service.employeeOptions(branchId || null, scope);
  }

  // ── counter ──
  @Get('my-sheets')
  @RequirePermissions('stock_audits.count')
  @ApiOperation({ summary: 'أوراق الجرد المُسندة إليّ' })
  async mySheets(@CurrentUser() user: AuthenticatedUser, @BranchScope() scope: string[] | null) {
    return this.service.mySheets(await this.actor(user, scope), true);
  }

  // ── audits ──
  @Get()
  @RequirePermissions('stock_audits.view')
  @ApiOperation({ summary: 'قائمة عمليات الجرد' })
  findAll(@Query() q: StockAuditQueryDto, @BranchScope() scope: string[] | null) {
    return this.service.findAll(q, scope);
  }

  @Get(':id/variances')
  @RequirePermissions('stock_audits.view', 'stock_audits.export')
  @ApiOperation({ summary: 'تقرير فروق الجرد (كل الأوراق في النطاق)' })
  variances(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthenticatedUser, @BranchScope() scope: string[] | null) {
    if (!has(user, 'approve') && !has(user, 'manage')) throw new ForbiddenException('ليس لديك صلاحية لتنفيذ هذا الإجراء');
    return this.service.variances(id, scope);
  }

  @Get(':id')
  @RequirePermissions('stock_audits.view')
  @ApiOperation({ summary: 'الجرد: الفروع ← أوراق المخازن' })
  findOne(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthenticatedUser, @BranchScope() scope: string[] | null) {
    return this.service.findOne(id, scope, has(user, 'approve') || has(user, 'manage'));
  }

  @Post()
  @RequirePermissions('stock_audits.manage')
  @ResponseMessage('تم إنشاء الجرد')
  @ApiOperation({ summary: 'إنشاء جرد — ورقة لكل مخزن مختار، مجمّعة حسب الفرع' })
  create(@Body() dto: CreateStockAuditDto, @CurrentUser('userId') actorId: string, @BranchScope() scope: string[] | null) {
    return this.service.create(dto, actorId, scope);
  }

  @Patch(':id')
  @RequirePermissions('stock_audits.manage')
  @ResponseMessage('تم حفظ الجرد')
  update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateStockAuditDto, @CurrentUser('userId') actorId: string, @BranchScope() scope: string[] | null) {
    return this.service.update(id, dto, actorId, scope);
  }

  @Post(':id/warehouses')
  @RequirePermissions('stock_audits.manage')
  @ResponseMessage('تمت إضافة المخازن')
  addWarehouses(@Param('id', ParseUUIDPipe) id: string, @Body() dto: AddAuditWarehousesDto, @CurrentUser('userId') actorId: string, @BranchScope() scope: string[] | null) {
    return this.service.addWarehouses(id, dto, actorId, scope);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @RequirePermissions('stock_audits.manage')
  @ResponseMessage('تم إلغاء الجرد')
  cancel(@Param('id', ParseUUIDPipe) id: string, @Body() dto: CancelDto, @CurrentUser('userId') actorId: string, @BranchScope() scope: string[] | null) {
    return this.service.cancelAudit(id, dto, actorId, scope);
  }

  // ── branch parts ──
  @Patch('branches/:partId')
  @RequirePermissions('stock_audits.manage')
  @ResponseMessage('تم الحفظ')
  updateBranch(@Param('partId', ParseUUIDPipe) partId: string, @Body() dto: UpdateAuditBranchDto, @CurrentUser('userId') actorId: string, @BranchScope() scope: string[] | null) {
    return this.service.updateBranch(partId, dto, scope).then((r) => (this.notify.supervisor(partId, r.newSupervisor, actorId), r));
  }

  @Put('branches/:partId/assignees')
  @RequirePermissions('stock_audits.manage')
  @ResponseMessage('تم تكليف الموظفين بكل أوراق الفرع')
  assignBranch(@Param('partId', ParseUUIDPipe) partId: string, @Body() dto: AssignEmployeesDto, @CurrentUser('userId') actorId: string, @BranchScope() scope: string[] | null) {
    return this.service.assignBranch(partId, dto, actorId, scope).then((r) => (this.notify.assigned(r.assigned, actorId), r));
  }

  // ── sheets ──
  @Get('sheets/:sheetId')
  @ApiOperation({ summary: 'ورقة جرد مخزن بأصنافها' })
  async sheet(@Param('sheetId', ParseUUIDPipe) sheetId: string, @CurrentUser() user: AuthenticatedUser, @BranchScope() scope: string[] | null) {
    if (!has(user, 'view') && !has(user, 'count')) throw new ForbiddenException('ليس لديك صلاحية لتنفيذ هذا الإجراء');
    const actor = await this.actor(user, has(user, 'view') ? scope : []);
    return this.service.sheetDetail(sheetId, actor);
  }

  @Get('sheets/:sheetId/excel')
  @ApiOperation({ summary: 'تنزيل ورقة الجرد Excel للعدّ' })
  async sheetExcel(@Param('sheetId', ParseUUIDPipe) sheetId: string, @CurrentUser() user: AuthenticatedUser, @BranchScope() scope: string[] | null, @Res() res: Response) {
    if (!has(user, 'export') || (!has(user, 'view') && !has(user, 'count'))) throw new ForbiddenException('ليس لديك صلاحية لتنفيذ هذا الإجراء');
    const actor = await this.actor(user, has(user, 'view') ? scope : []);
    const { buffer, filename } = await this.excel.download(sheetId, actor);
    sendXlsx(res, buffer, filename);
  }

  @Post('sheets/:sheetId/excel/preview')
  @HttpCode(200)
  @RequirePermissions('stock_audits.count')
  @UseInterceptors(FileInterceptor('file', EXCEL_UPLOAD_OPTIONS))
  @ApiOperation({ summary: 'معاينة ملف Excel للعدّ قبل الحفظ (لا يحفظ شيئاً)' })
  async sheetExcelPreview(
    @Param('sheetId', ParseUUIDPipe) sheetId: string,
    @UploadedFile() file: UploadedExcel,
    @Body('mode') mode: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
    @BranchScope() scope: string[] | null,
  ) {
    return this.excel.preview(sheetId, file, mode, await this.actor(user, scope));
  }

  @Get('sheets/:sheetId/lines/:lineId/entries')
  @RequirePermissions('stock_audits.view')
  lineEntries(@Param('sheetId', ParseUUIDPipe) sheetId: string, @Param('lineId', ParseUUIDPipe) lineId: string, @BranchScope() scope: string[] | null) {
    return this.service.lineEntries(sheetId, lineId, scope);
  }

  @Put('sheets/:sheetId/assignees')
  @RequirePermissions('stock_audits.manage')
  @ResponseMessage('تم حفظ المكلّفين')
  assignSheet(@Param('sheetId', ParseUUIDPipe) sheetId: string, @Body() dto: AssignEmployeesDto, @CurrentUser('userId') actorId: string, @BranchScope() scope: string[] | null) {
    return this.service.assignSheet(sheetId, dto, actorId, scope).then((r) => (this.notify.assigned(r.assigned, actorId), r));
  }

  @Patch('sheets/:sheetId')
  @RequirePermissions('stock_audits.manage')
  @ResponseMessage('تم الحفظ')
  updateSheet(@Param('sheetId', ParseUUIDPipe) sheetId: string, @Body() dto: UpdateSheetDto, @CurrentUser('userId') actorId: string, @BranchScope() scope: string[] | null) {
    return this.service.updateSheet(sheetId, dto, actorId, scope);
  }

  @Post('sheets/:sheetId/cancel')
  @HttpCode(200)
  @RequirePermissions('stock_audits.manage')
  @ResponseMessage('تم إلغاء ورقة الجرد')
  cancelSheet(@Param('sheetId', ParseUUIDPipe) sheetId: string, @Body() dto: CancelDto, @CurrentUser('userId') actorId: string, @BranchScope() scope: string[] | null) {
    return this.service.cancelSheet(sheetId, dto, actorId, scope);
  }

  @Post('sheets/:sheetId/start')
  @HttpCode(200)
  @RequirePermissions('stock_audits.count')
  @ResponseMessage('بدأ العدّ — تم أخذ لقطة المخزن')
  async start(@Param('sheetId', ParseUUIDPipe) sheetId: string, @CurrentUser() user: AuthenticatedUser, @BranchScope() scope: string[] | null) {
    return this.service.start(sheetId, await this.actor(user, scope));
  }

  @Put('sheets/:sheetId/counts')
  @RequirePermissions('stock_audits.count')
  @ResponseMessage('تم حفظ الكميات')
  async counts(@Param('sheetId', ParseUUIDPipe) sheetId: string, @Body() dto: SaveCountsDto, @CurrentUser() user: AuthenticatedUser, @BranchScope() scope: string[] | null) {
    return this.service.saveCounts(sheetId, dto, await this.actor(user, scope));
  }

  @Put('sheets/:sheetId/reasons')
  @ResponseMessage('تم حفظ أسباب الفروق')
  async reasons(@Param('sheetId', ParseUUIDPipe) sheetId: string, @Body() dto: SaveReasonsDto, @CurrentUser() user: AuthenticatedUser, @BranchScope() scope: string[] | null) {
    const approver = has(user, 'approve');
    if (!approver && !has(user, 'count')) throw new ForbiddenException('ليس لديك صلاحية لتنفيذ هذا الإجراء');
    return this.service.saveReasons(sheetId, dto, await this.actor(user, scope), approver);
  }

  @Post('sheets/:sheetId/submit')
  @HttpCode(200)
  @RequirePermissions('stock_audits.count')
  @ResponseMessage('تم تسليم ورقة الجرد للاعتماد')
  async submit(@Param('sheetId', ParseUUIDPipe) sheetId: string, @Body() dto: SubmitSheetDto, @CurrentUser() user: AuthenticatedUser, @BranchScope() scope: string[] | null) {
    const actor = await this.actor(user, scope);
    return this.service.submit(sheetId, dto, actor).then((r) => (this.notify.submitted(sheetId, actor), r));
  }

  @Post('sheets/:sheetId/return')
  @HttpCode(200)
  @RequirePermissions('stock_audits.approve')
  @ResponseMessage('تم إرجاع الورقة لإعادة العدّ')
  returnSheet(@Param('sheetId', ParseUUIDPipe) sheetId: string, @Body() dto: ReturnSheetDto, @CurrentUser('userId') actorId: string, @BranchScope() scope: string[] | null) {
    return this.service.returnSheet(sheetId, dto, actorId, scope).then((r) => (this.notify.returned(sheetId, actorId), r));
  }

  @Post('sheets/:sheetId/approve')
  @HttpCode(200)
  @RequirePermissions('stock_audits.approve')
  @ResponseMessage('تم اعتماد ورقة الجرد وترحيل التسوية')
  async approve(@Param('sheetId', ParseUUIDPipe) sheetId: string, @Body() dto: ApproveSheetDto, @CurrentUser() user: AuthenticatedUser, @BranchScope() scope: string[] | null) {
    return this.service.approve(sheetId, dto, await this.actor(user, scope)).then((r) => (this.notify.approved(sheetId, user.userId), r));
  }

  @Post('sheets/:sheetId/reverse')
  @HttpCode(200)
  @RequirePermissions('stock_audits.reverse')
  @ResponseMessage('تم عكس ورقة الجرد وتسويتها')
  reverse(@Param('sheetId', ParseUUIDPipe) sheetId: string, @Body() dto: ReverseSheetDto, @CurrentUser('userId') actorId: string, @BranchScope() scope: string[] | null) {
    return this.service.reverse(sheetId, dto, actorId, scope).then((r) => (this.notify.reversed(sheetId, actorId), r));
  }
}
