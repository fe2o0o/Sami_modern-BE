import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Notification } from './entities/notification.entity';
import { NotificationService } from './notification.service';
import { NotificationController } from './notification.controller';
import { NotificationRule } from './entities/notification-rule.entity';
import { NotificationRuleService } from './notification-rule.service';
import { NotificationRuleController } from './notification-rule.controller';
import { HrNotifications } from './producers/hr.notifications';
import { SalesNotifications } from './producers/sales.notifications';
import { InventoryNotifications } from './producers/inventory.notifications';
import { ManufacturingNotifications } from './producers/manufacturing.notifications';
import { NotificationLogService } from './notification-log.service';
import { NotificationLogController } from './notification-log.controller';

/**
 * Global so any feature module can inject NotificationService to emit
 * notifications without importing this module (and without import cycles).
 */
@Global()
@Module({
  imports: [TypeOrmModule.forFeature([Notification, NotificationRule])],
  controllers: [NotificationController, NotificationRuleController, NotificationLogController],
  providers: [NotificationService, NotificationRuleService, HrNotifications, SalesNotifications, InventoryNotifications, ManufacturingNotifications, NotificationLogService],
  exports: [NotificationService, NotificationRuleService, HrNotifications, SalesNotifications, InventoryNotifications, ManufacturingNotifications],
})
export class NotificationModule {}
