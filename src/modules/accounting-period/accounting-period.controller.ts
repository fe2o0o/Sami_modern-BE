import { ReopenDto } from './dto/reopen.dto';
import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { AccountingPeriodService } from './accounting-period.service';
import { UpdateAccountingPeriodDto } from './dto/update-accounting-period.dto';
import { ResponseMessage } from '../../common/decorators/response-message.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { RequirePermissions } from '../permissions/decorators/require-permissions.decorator';
import { FinanceNotifications } from '../notification/producers/finance.notifications';

@ApiTags('Accounting Periods')
@ApiBearerAuth('access-token')
@Controller('accounting-periods')
export class AccountingPeriodController {
  constructor(
    private readonly periodService: AccountingPeriodService,
    private readonly notify: FinanceNotifications,
  ) {}

  @Get()
  @RequirePermissions('fiscal_years.view')
  @ApiQuery({ name: 'fiscalYearId', required: true })
  @ApiOperation({ summary: 'عرض الفترات المحاسبية لسنة مالية' })
  findAll(@Query('fiscalYearId', ParseUUIDPipe) fiscalYearId: string) {
    return this.periodService.findByFiscalYear(fiscalYearId);
  }

  @Get(':id')
  @RequirePermissions('fiscal_years.view')
  @ApiOperation({ summary: 'عرض فترة محاسبية' })
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.periodService.findOne(id);
  }

  @Put(':id')
  @RequirePermissions('fiscal_years.manage')
  @ResponseMessage('تم تعديل الفترة المحاسبية بنجاح')
  @ApiOperation({ summary: 'تعديل فترة محاسبية (المفتوحة فقط)' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateAccountingPeriodDto,
    @CurrentUser('userId') actorId: string,
  ) {
    return this.periodService.update(id, dto, actorId);
  }

  @Post(':id/close')
  @RequirePermissions('fiscal_years.manage')
  @ResponseMessage('تم إغلاق الفترة المحاسبية بنجاح')
  @ApiOperation({ summary: 'إغلاق الفترة المحاسبية' })
  close(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('userId') actorId: string,
  ) {
    return this.periodService.close(id, actorId).then((r) => (this.notify.periodChanged(id, 'closed', actorId), r));
  }

  @Post(':id/reopen')
  @RequirePermissions('fiscal_years.manage')
  @ResponseMessage('تم إعادة فتح الفترة المحاسبية بنجاح')
  @ApiOperation({ summary: 'إعادة فتح الفترة المحاسبية' })
  reopen(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReopenDto,
    @CurrentUser('userId') actorId: string,
  ) {
    return this.periodService.reopen(id, dto.reason, actorId).then((r) => (this.notify.periodChanged(id, 'reopened', actorId), r));
  }
}
