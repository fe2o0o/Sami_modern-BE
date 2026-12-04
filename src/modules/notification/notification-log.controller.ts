import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermissions } from '../permissions/decorators/require-permissions.decorator';
import { NotificationLogService } from './notification-log.service';
import { NotificationLogQueryDto } from './dto/notification-log.dto';

/** «سجل الإشعارات» — every delivered notification (admin, read-only). */
@ApiTags('Notification log')
@ApiBearerAuth('access-token')
@Controller('notification-log')
export class NotificationLogController {
  constructor(private readonly service: NotificationLogService) {}

  @Get()
  @RequirePermissions('notification_log.view')
  @ApiOperation({ summary: 'سجل الإشعارات' })
  list(@Query() q: NotificationLogQueryDto) {
    return this.service.list(q);
  }

  @Get('summary')
  @RequirePermissions('notification_log.view')
  @ApiOperation({ summary: 'ملخص سجل الإشعارات' })
  summary(@Query() q: NotificationLogQueryDto) {
    return this.service.summary(q);
  }

  @Get('options')
  @RequirePermissions('notification_log.view')
  @ApiOperation({ summary: 'خيارات فلاتر سجل الإشعارات' })
  options() {
    return this.service.options();
  }
}
