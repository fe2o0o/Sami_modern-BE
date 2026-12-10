import { Body, Controller, Delete, ForbiddenException, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, Put, Query, UseGuards, Headers, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { EXCEL_UPLOAD_OPTIONS } from '../../common/excel/excel-upload.options';
import { sendXlsx } from '../../common/excel/excel-download.util';
import type { UploadedExcel } from '../../common/excel/excel.types';
import { StockAuditExcelService } from '../stock-audit/stock-audit-excel.service';
import { StockAuditNotifications } from '../notification/producers/stock-audit.notifications';
import { DataSource } from 'typeorm';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../auth/decorators/public.decorator';
import { ResponseMessage } from '../../common/decorators/response-message.decorator';
import { ManufacturingNotifications } from '../notification/producers/manufacturing.notifications';
import { WebPushService } from '../notification/web-push.service';
import { PushEndpointDto, PushMuteDto, PushSubscribeDto } from '../notification/dto/push.dto';
import { Employee } from '../employee/entities/employee.entity';
import { CurrentEmployee, EmployeeAppGuard, RequireAppFeature } from './employee-app.guard';
import { AttendanceCalcService } from './attendance-calc.service';
import { AttendancePunchService } from './attendance-punch.service';
import { LeaveService } from './leave.service';
import { HrRequestService } from './hr-request.service';
import { PortalService } from './portal.service';
import { MySalesService } from './my-sales.service';
import { ProductionPortalService } from './production-portal.service';
import { AuditActor, StockAuditService } from '../stock-audit/stock-audit.service';
import { StockAuditEntrySource } from '../stock-audit/stock-audit.enum';
import { SaveCountsDto, SaveReasonsDto, SubmitSheetDto } from '../stock-audit/dto/stock-audit.dto';
import { PermissionService } from './permission.service';
import { PermissionBodyDto, PermissionPreviewQueryDto } from './dto/permission.dto';
import { AppFeature, HrRequestStatus, LeaveRequestStatus, RequestSource, appFeaturesOf } from './attendance.enum';
import { cairoToday } from './attendance-time.util';
import { NotificationService } from '../notification/notification.service';
import { NotificationQueryDto } from '../notification/dto/notification-query.dto';
import { NotificationPollDto } from '../notification/dto/notification-poll.dto';
import { AppListQueryDto, MySalesQueryDto, HrRequestBodyDto, LeavePreviewQueryDto, LeaveRequestBodyDto, ProductionListQueryDto, ProductionStageMoveDto } from './dto/leave.dto';

/** «بوابة الموظف» — home summary, leave, HR requests, product catalog, customer balances. */
@ApiTags('Employee App')
@ApiBearerAuth('access-token')
@Public()
@UseGuards(EmployeeAppGuard)
@Controller('employee-app')
export class EmployeePortalController {
  constructor(
    private readonly calc: AttendanceCalcService,
    private readonly punch: AttendancePunchService,
    private readonly leave: LeaveService,
    private readonly requests: HrRequestService,
    private readonly portal: PortalService,
    private readonly sales: MySalesService,
    private readonly permissions: PermissionService,
    private readonly dataSource: DataSource,
    private readonly productionPortal: ProductionPortalService,
    private readonly notifications: NotificationService,
    private readonly mfgNotify: ManufacturingNotifications,
    private readonly push: WebPushService,
    private readonly stockAudit: StockAuditService,
    private readonly stockAuditExcel: StockAuditExcelService,
    private readonly stockAuditNotify: StockAuditNotifications,
  ) {}

  /** The portal never shows system quantities or values (blind count). */
  private auditActor(e: Employee): AuditActor {
    return { userId: e.userId ?? null, employeeId: e.id, source: StockAuditEntrySource.PORTAL, scope: [], canManage: false, seeSystem: false };
  }

  // ── «الإشعارات» — the signed-in employee's own inbox only (rows filtered by employee id) ──
  @Get('notifications')
  @ApiOperation({ summary: 'إشعاراتي (بوابة الموظف)' })
  myNotifications(@CurrentEmployee() e: Employee, @Query() q: NotificationQueryDto) {
    return this.notifications.findMine({ employeeId: e.id }, q);
  }

  @Get('notifications/poll')
  pollNotifications(@CurrentEmployee() e: Employee, @Query() q: NotificationPollDto) {
    return this.notifications.poll({ employeeId: e.id }, q.after);
  }

  // Web Push — this phone / browser
  @Get('notifications/push/key')
  async pushKey() {
    return { publicKey: await this.push.publicKey() };
  }

  @Post('notifications/push/subscribe')
  @HttpCode(200)
  pushSubscribe(@CurrentEmployee() e: Employee, @Body() dto: PushSubscribeDto, @Headers('user-agent') ua?: string) {
    return this.push.subscribe({ employeeId: e.id }, { ...dto, userAgent: ua ?? null });
  }

  @Post('notifications/push/unsubscribe')
  @HttpCode(200)
  pushUnsubscribe(@CurrentEmployee() e: Employee, @Body() dto: PushEndpointDto) {
    return this.push.unsubscribe({ employeeId: e.id }, dto.endpoint);
  }

  @Post('notifications/push/mute')
  @HttpCode(200)
  pushMute(@CurrentEmployee() e: Employee, @Body() dto: PushMuteDto) {
    return this.push.mute({ employeeId: e.id }, dto.endpoint, dto.until ? new Date(dto.until) : null);
  }

  @Get('notifications/unread-count')
  myUnreadNotifications(@CurrentEmployee() e: Employee) {
    return this.notifications.unreadCount({ employeeId: e.id });
  }

  @Post('notifications/read-all')
  @HttpCode(200)
  readAllNotifications(@CurrentEmployee() e: Employee) {
    return this.notifications.markAllRead({ employeeId: e.id });
  }

  @Post('notifications/:id/read')
  @HttpCode(200)
  readNotification(@CurrentEmployee() e: Employee, @Param('id', ParseUUIDPipe) id: string) {
    return this.notifications.markRead({ employeeId: e.id }, id);
  }

  @Delete('notifications/read')
  clearReadNotifications(@CurrentEmployee() e: Employee) {
    return this.notifications.removeRead({ employeeId: e.id });
  }

  @Delete('notifications/:id')
  removeNotification(@CurrentEmployee() e: Employee, @Param('id', ParseUUIDPipe) id: string) {
    return this.notifications.remove({ employeeId: e.id }, id);
  }

  // ── «التصنيع» (operations supervisor) ──
  @Get('production/orders')
  @RequireAppFeature(AppFeature.PRODUCTION)
  @ApiOperation({ summary: 'أوامر التصنيع الداخلي في فروعي' })
  productionOrders(@CurrentEmployee() e: Employee, @Query() q: ProductionListQueryDto) {
    return this.productionPortal.list(e, q);
  }

  @Get('production/options')
  @RequireAppFeature(AppFeature.PRODUCTION)
  productionOptions(@CurrentEmployee() e: Employee) {
    return this.productionPortal.options(e);
  }

  @Get('production/orders/:id')
  @RequireAppFeature(AppFeature.PRODUCTION)
  productionOrder(@CurrentEmployee() e: Employee, @Param('id', ParseUUIDPipe) id: string) {
    return this.productionPortal.detail(e, id);
  }

  @Post('production/orders/:id/start')
  @HttpCode(200)
  @RequireAppFeature(AppFeature.PRODUCTION)
  @ResponseMessage('تم بدء تنفيذ الأمر')
  productionStart(@CurrentEmployee() e: Employee, @Param('id', ParseUUIDPipe) id: string) {
    return this.productionPortal.startOrder(e, id).then((r) => (this.mfgNotify.started(id, { userId: e.userId, label: e.name }), r));
  }

  @Post('production/orders/:id/stages/:stageId/:action')
  @HttpCode(200)
  @RequireAppFeature(AppFeature.PRODUCTION)
  productionMove(
    @CurrentEmployee() e: Employee,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('stageId', ParseUUIDPipe) stageId: string,
    @Param('action') action: string,
    @Body() dto: ProductionStageMoveDto,
  ) {
    if (action !== 'start' && action !== 'complete' && action !== 'undo') throw new NotFoundException();
    return this.productionPortal
      .move(e, id, stageId, action, dto)
      .then((r) => (this.mfgNotify.stageMoved(id, stageId, action, { userId: e.userId, label: e.name }), r));
  }

  // ── «الجرد» — only the sheets assigned to the employee (or their branch part as supervisor) ──
  @Get('stock-audit/sheets')
  @RequireAppFeature(AppFeature.STOCK_AUDIT)
  @ApiOperation({ summary: 'أوراق الجرد المُسندة إليّ' })
  stockAuditSheets(@CurrentEmployee() e: Employee) {
    return this.stockAudit.mySheets(this.auditActor(e));
  }

  @Get('stock-audit/sheets/:id')
  @RequireAppFeature(AppFeature.STOCK_AUDIT)
  stockAuditSheet(@CurrentEmployee() e: Employee, @Param('id', ParseUUIDPipe) id: string) {
    return this.stockAudit.sheetDetail(id, this.auditActor(e));
  }

  @Post('stock-audit/sheets/:id/start')
  @HttpCode(200)
  @RequireAppFeature(AppFeature.STOCK_AUDIT)
  @ResponseMessage('بدأ العدّ')
  stockAuditStart(@CurrentEmployee() e: Employee, @Param('id', ParseUUIDPipe) id: string) {
    return this.stockAudit.start(id, this.auditActor(e));
  }

  @Put('stock-audit/sheets/:id/counts')
  @RequireAppFeature(AppFeature.STOCK_AUDIT)
  @ResponseMessage('تم حفظ الكميات')
  stockAuditCounts(@CurrentEmployee() e: Employee, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SaveCountsDto) {
    return this.stockAudit.saveCounts(id, dto, this.auditActor(e));
  }

  @Get('stock-audit/sheets/:id/excel')
  @RequireAppFeature(AppFeature.STOCK_AUDIT)
  async stockAuditExcelDownload(@CurrentEmployee() e: Employee, @Param('id', ParseUUIDPipe) id: string, @Res() res: Response) {
    const { buffer, filename } = await this.stockAuditExcel.download(id, this.auditActor(e));
    sendXlsx(res, buffer, filename);
  }

  @Post('stock-audit/sheets/:id/excel/preview')
  @HttpCode(200)
  @RequireAppFeature(AppFeature.STOCK_AUDIT)
  @UseInterceptors(FileInterceptor('file', EXCEL_UPLOAD_OPTIONS))
  stockAuditExcelPreview(
    @CurrentEmployee() e: Employee,
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file: UploadedExcel,
    @Body('mode') mode: string | undefined,
  ) {
    return this.stockAuditExcel.preview(id, file, mode, this.auditActor(e));
  }

  @Put('stock-audit/sheets/:id/reasons')
  @RequireAppFeature(AppFeature.STOCK_AUDIT)
  @ResponseMessage('تم الحفظ')
  stockAuditReasons(@CurrentEmployee() e: Employee, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SaveReasonsDto) {
    return this.stockAudit.saveReasons(id, dto, this.auditActor(e), false);
  }

  @Post('stock-audit/sheets/:id/submit')
  @HttpCode(200)
  @RequireAppFeature(AppFeature.STOCK_AUDIT)
  @ResponseMessage('تم تسليم ورقة الجرد')
  stockAuditSubmit(@CurrentEmployee() e: Employee, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SubmitSheetDto) {
    return this.stockAudit.submit(id, dto, this.auditActor(e)).then((r) => (this.stockAuditNotify.submitted(id, { employeeId: e.id, userId: e.userId ?? null }), r));
  }

  @Get('home')
  @ApiOperation({ summary: 'ملخص الرئيسية: حالة اليوم، الطلبات المفتوحة، رصيد الإجازات' })
  async home(@CurrentEmployee() e: Employee) {
    const features = appFeaturesOf(e);
    const out: Record<string, unknown> = { features, today: cairoToday() };
    if (features.includes(AppFeature.ATTENDANCE)) {
      const shift = await this.calc.shiftFor(e.shiftId);
      const workDate = await this.calc.workDateForPunch(e.id, shift, new Date());
      const [nextType, days] = await Promise.all([this.punch.nextType(e.id, workDate), this.calc.computeDays([e], workDate, workDate)]);
      out['attendance'] = { workDate, nextType, day: days.get(e.id)?.[0] ?? null };
    }
    if (features.includes(AppFeature.LEAVE)) {
      const year = Number(cairoToday().slice(0, 4));
      const [balances, mine] = await Promise.all([this.leave.balancesFor([e.id], year), this.leave.mine(e.id)]);
      const perm = await this.permissions.mine(e.id);
      out['permissions'] = { pending: perm.items.filter((x) => x.status === LeaveRequestStatus.PENDING).length, balance: perm.balance };
      out['leave'] = {
        balances: (balances.get(e.id) ?? []).filter((b) => b.hasBalance),
        pending: mine.filter((l) => l.status === LeaveRequestStatus.PENDING).length,
        upcoming: mine.filter((l) => l.status === LeaveRequestStatus.APPROVED && l.toDate >= cairoToday()).slice(0, 3),
      };
    }
    if (features.includes(AppFeature.REQUESTS)) {
      const mine = await this.requests.mine(e.id);
      out['requests'] = { open: mine.filter((r) => r.status === HrRequestStatus.NEW || r.status === HrRequestStatus.IN_PROGRESS).length };
    }
    if (features.includes(AppFeature.SALES)) {
      out['sales'] = await this.sales.monthCard(e);
    }
    return out;
  }

  // ── leave ──
  @Get('leave')
  @RequireAppFeature(AppFeature.LEAVE)
  @ApiOperation({ summary: 'أنواع الإجازات ورصيدي وطلباتي' })
  async myLeave(@CurrentEmployee() e: Employee) {
    const year = Number(cairoToday().slice(0, 4));
    const [balances, requests] = await Promise.all([this.leave.balancesFor([e.id], year), this.leave.mine(e.id)]);
    return { year, balances: balances.get(e.id) ?? [], requests };
  }

  @Get('leave/preview')
  @RequireAppFeature(AppFeature.LEAVE)
  preview(@CurrentEmployee() e: Employee, @Query() q: LeavePreviewQueryDto) {
    return this.leave.preview(e, q);
  }

  @Post('leave')
  @RequireAppFeature(AppFeature.LEAVE)
  @ResponseMessage('تم إرسال طلب الإجازة')
  requestLeave(@CurrentEmployee() e: Employee, @Body() dto: LeaveRequestBodyDto) {
    return this.leave.create(e, dto, RequestSource.APP, null);
  }

  @Post('leave/:id/cancel')
  @HttpCode(200)
  @RequireAppFeature(AppFeature.LEAVE)
  @ResponseMessage('تم سحب الطلب')
  cancelLeave(@CurrentEmployee() e: Employee, @Param('id', ParseUUIDPipe) id: string) {
    return this.leave.cancelMine(e.id, id);
  }

  // ── permissions (مأمورية / شخصي) — part of the leave section ──
  @Get('permissions')
  @RequireAppFeature(AppFeature.LEAVE)
  @ApiOperation({ summary: 'أذوناتي ورصيد الإذن الشخصي هذا الشهر' })
  myPermissions(@CurrentEmployee() e: Employee) {
    return this.permissions.mine(e.id);
  }

  @Get('permissions/preview')
  @RequireAppFeature(AppFeature.LEAVE)
  previewPermission(@CurrentEmployee() e: Employee, @Query() q: PermissionPreviewQueryDto) {
    return this.permissions.preview(e, q);
  }

  @Post('permissions')
  @RequireAppFeature(AppFeature.LEAVE)
  @ResponseMessage('تم إرسال طلب الإذن')
  requestPermission(@CurrentEmployee() e: Employee, @Body() dto: PermissionBodyDto) {
    return this.permissions.create(e, dto, RequestSource.APP, null);
  }

  @Post('permissions/:id/cancel')
  @HttpCode(200)
  @RequireAppFeature(AppFeature.LEAVE)
  @ResponseMessage('تم سحب الطلب')
  cancelPermission(@CurrentEmployee() e: Employee, @Param('id', ParseUUIDPipe) id: string) {
    return this.permissions.cancelMine(e.id, id);
  }

  // ── HR requests ──
  @Get('requests')
  @RequireAppFeature(AppFeature.REQUESTS)
  myRequests(@CurrentEmployee() e: Employee) {
    return this.requests.mine(e.id);
  }

  @Post('requests')
  @RequireAppFeature(AppFeature.REQUESTS)
  @ResponseMessage('تم إرسال الطلب للموارد البشرية')
  createRequest(@CurrentEmployee() e: Employee, @Body() dto: HrRequestBodyDto) {
    return this.requests.create(e.id, dto);
  }

  @Post('requests/:id/cancel')
  @HttpCode(200)
  @RequireAppFeature(AppFeature.REQUESTS)
  @ResponseMessage('تم سحب الطلب')
  cancelRequest(@CurrentEmployee() e: Employee, @Param('id', ParseUUIDPipe) id: string) {
    return this.requests.cancelMine(e.id, id);
  }

  // ── catalog ──
  @Get('categories')
  @RequireAppFeature(AppFeature.PRODUCTS)
  categories() {
    return this.portal.categories();
  }

  @Get('products')
  @RequireAppFeature(AppFeature.PRODUCTS)
  products(@CurrentEmployee() e: Employee, @Query() q: AppListQueryDto) {
    return this.portal.products(e, q);
  }

  @Get('products/:id')
  @RequireAppFeature(AppFeature.PRODUCTS)
  product(@CurrentEmployee() e: Employee, @Param('id', ParseUUIDPipe) id: string) {
    return this.portal.product(e, id);
  }

  // ── customers ──
  @Get('customers')
  @RequireAppFeature(AppFeature.CUSTOMERS)
  customers(@CurrentEmployee() e: Employee, @Query() q: AppListQueryDto) {
    return this.portal.customers(e, q);
  }

  @Get('customers/:id')
  @RequireAppFeature(AppFeature.CUSTOMERS)
  customer(@CurrentEmployee() e: Employee, @Param('id', ParseUUIDPipe) id: string) {
    return this.portal.customer(e, id);
  }

  // ── «مبيعاتي» ──
  @Get('sales')
  @RequireAppFeature(AppFeature.SALES)
  @ApiOperation({ summary: 'مبيعاتي: الفواتير والعملاء والمنتجات وحالة التسليم (بدون عمولات)' })
  async mySales(@CurrentEmployee() e: Employee, @Query() q: MySalesQueryDto) {
    if (!q.employeeId || q.employeeId === e.id) return this.sales.mySales(e, q.from, q.to);
    if (!appFeaturesOf(e).includes(AppFeature.SALES_ALL)) throw new ForbiddenException('عرض مبيعات الموظفين الآخرين غير متاح لك');
    const other = await this.dataSource.getRepository(Employee).findOne({ where: { id: q.employeeId }, withDeleted: true });
    if (!other) throw new NotFoundException('الموظف غير موجود');
    return this.sales.mySales(other, q.from, q.to, await this.portal.branchIdsOf(e.id));
  }

  @Get('sales/team')
  @RequireAppFeature(AppFeature.SALES_ALL)
  @ApiOperation({ summary: 'مبيعات كل الموظفين (في فروعي) — بدون عمولات' })
  async salesTeam(@CurrentEmployee() e: Employee, @Query() q: MySalesQueryDto) {
    return this.sales.team(q.from, q.to, await this.portal.branchIdsOf(e.id));
  }
}
