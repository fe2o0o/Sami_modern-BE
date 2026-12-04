import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Notification } from './entities/notification.entity';
import { NotificationService } from './notification.service';
import { NotificationController } from './notification.controller';
import { NotificationRule } from './entities/notification-rule.entity';
import { NotificationRuleService } from './notification-rule.service';
import { NotificationRuleController } from './notification-rule.controller';
import { HrNotifications } from './producers/hr.notifications';

/**
 * Global so any feature module can inject NotificationService to emit
 * notifications without importing this module (and without import cycles).
 */
@Global()
@Module({
  imports: [TypeOrmModule.forFeature([Notification, NotificationRule])],
  controllers: [NotificationController, NotificationRuleController],
  providers: [NotificationService, NotificationRuleService, HrNotifications],
  exports: [NotificationService, NotificationRuleService, HrNotifications],
})
export class NotificationModule {}
