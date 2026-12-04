import {
  Body,
  Controller,
  Delete,
  Headers,
  HttpCode,
  Post,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { NotificationService } from './notification.service';
import { NotificationQueryDto } from './dto/notification-query.dto';
import { NotificationPollDto } from './dto/notification-poll.dto';
import { WebPushService } from './web-push.service';
import { PushEndpointDto, PushMuteDto, PushSubscribeDto } from './dto/push.dto';

/**
 * The signed-in user's own inbox. No permission keys — every authenticated
 * user may read/clear their own notifications (rows are filtered by userId).
 */
@ApiTags('Notifications')
@ApiBearerAuth('access-token')
@Controller('notifications')
export class NotificationController {
  constructor(
    private readonly service: NotificationService,
    private readonly push: WebPushService,
  ) {}

  // ── Web Push (this browser) ──

  @Get('push/key')
  @ApiOperation({ summary: 'المفتاح العام لتنبيهات الجهاز (VAPID)' })
  async pushKey() {
    return { publicKey: await this.push.publicKey() };
  }

  @Post('push/subscribe')
  @HttpCode(200)
  @ApiOperation({ summary: 'تفعيل تنبيهات الجهاز لهذا المتصفح' })
  pushSubscribe(@CurrentUser('userId') userId: string, @Body() dto: PushSubscribeDto, @Headers('user-agent') ua?: string) {
    return this.push.subscribe({ userId }, { ...dto, userAgent: ua ?? null });
  }

  @Post('push/unsubscribe')
  @HttpCode(200)
  @ApiOperation({ summary: 'إيقاف تنبيهات الجهاز لهذا المتصفح' })
  pushUnsubscribe(@CurrentUser('userId') userId: string, @Body() dto: PushEndpointDto) {
    return this.push.unsubscribe({ userId }, dto.endpoint);
  }

  @Post('push/mute')
  @HttpCode(200)
  @ApiOperation({ summary: '«لا تزعجني» على هذا المتصفح' })
  pushMute(@CurrentUser('userId') userId: string, @Body() dto: PushMuteDto) {
    return this.push.mute({ userId }, dto.endpoint, dto.until ? new Date(dto.until) : null);
  }

  @Get()
  @ApiOperation({ summary: 'إشعاراتي' })
  findMine(
    @CurrentUser('userId') userId: string,
    @Query() q: NotificationQueryDto,
  ) {
    return this.service.findMine({ userId }, q);
  }

  @Get('poll')
  @ApiOperation({ summary: 'الإشعارات الجديدة منذ آخر استعلام + عدد غير المقروء' })
  poll(@CurrentUser('userId') userId: string, @Query() q: NotificationPollDto) {
    return this.service.poll({ userId }, q.after);
  }

  @Get('unread-count')
  @ApiOperation({ summary: 'عدد الإشعارات غير المقروءة' })
  unreadCount(@CurrentUser('userId') userId: string) {
    return this.service.unreadCount({ userId });
  }

  @Patch('read-all')
  @ApiOperation({ summary: 'تعليم كل الإشعارات كمقروءة' })
  markAllRead(@CurrentUser('userId') userId: string) {
    return this.service.markAllRead({ userId });
  }

  @Delete('read')
  @ApiOperation({ summary: 'حذف الإشعارات المقروءة' })
  removeRead(@CurrentUser('userId') userId: string) {
    return this.service.removeRead({ userId });
  }

  @Patch(':id/read')
  @ApiOperation({ summary: 'تعليم إشعار كمقروء' })
  markRead(
    @CurrentUser('userId') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.service.markRead({ userId }, id);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'حذف إشعار' })
  remove(
    @CurrentUser('userId') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.service.remove({ userId }, id);
  }
}
