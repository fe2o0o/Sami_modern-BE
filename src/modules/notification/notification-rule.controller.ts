import { Body, Controller, Get, Param, Post, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { ResponseMessage } from '../../common/decorators/response-message.decorator';
import { RequirePermissions } from '../permissions/decorators/require-permissions.decorator';
import { NotificationRuleService } from './notification-rule.service';
import { UpdateNotificationRuleDto } from './dto/notification-rule.dto';
import { NotificationScheduler } from './notification-scheduler.service';

/** «إعدادات الإشعارات» — which events notify whom. */
@ApiTags('Notification settings')
@ApiBearerAuth('access-token')
@Controller('notification-rules')
export class NotificationRuleController {
  constructor(
    private readonly service: NotificationRuleService,
    private readonly scheduler: NotificationScheduler,
  ) {}

  @Get('daily/runs')
  @RequirePermissions('notification_settings.view')
  @ApiOperation({ summary: 'آخر تشغيل للتنبيهات اليومية' })
  dailyRuns() {
    return this.scheduler.lastRuns();
  }

  @Post('daily/:job/run')
  @RequirePermissions('notification_settings.edit')
  @ResponseMessage('تم تشغيل التنبيه اليومي')
  @ApiOperation({ summary: 'تشغيل تنبيه يومي الآن' })
  runDaily(@Param('job') job: string) {
    return this.scheduler.runNow(job);
  }

  @Get()
  @RequirePermissions('notification_settings.view')
  @ApiOperation({ summary: 'إعدادات الإشعارات' })
  list() {
    return this.service.list();
  }

  @Get(':type/recipients')
  @RequirePermissions('notification_settings.view')
  @ApiOperation({ summary: 'معاينة مستلمي الإشعار' })
  recipients(@Param('type') type: string) {
    return this.service.recipients(type);
  }

  @Put(':type')
  @RequirePermissions('notification_settings.edit')
  @ResponseMessage('تم حفظ إعداد الإشعار')
  @ApiOperation({ summary: 'تعديل إعداد إشعار' })
  update(@Param('type') type: string, @Body() dto: UpdateNotificationRuleDto, @CurrentUser('userId') userId: string) {
    return this.service.update(type, dto, userId);
  }

  @Post(':type/reset')
  @RequirePermissions('notification_settings.edit')
  @ResponseMessage('تمت استعادة الإعداد الافتراضي')
  @ApiOperation({ summary: 'استعادة الإعداد الافتراضي' })
  reset(@Param('type') type: string) {
    return this.service.reset(type);
  }
}
