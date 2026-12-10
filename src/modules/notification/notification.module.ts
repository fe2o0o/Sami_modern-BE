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
import { StockAuditNotifications } from './producers/stock-audit.notifications';
import { ManufacturingNotifications } from './producers/manufacturing.notifications';
import { NotificationLogService } from './notification-log.service';
import { NotificationLogController } from './notification-log.controller';
import { PushSubscription } from './entities/push-subscription.entity';
import { SystemSetting } from './entities/system-setting.entity';
import { ScheduledJobRun } from './entities/scheduled-job-run.entity';
import { WebPushService } from './web-push.service';
import { DailyNotifications } from './producers/daily.notifications';
import { NotificationScheduler } from './notification-scheduler.service';
import { FinanceNotifications } from './producers/finance.notifications';
import { PayrollNotifications } from './producers/payroll.notifications';
import { SecurityNotifications } from './producers/security.notifications';

/**
 * Global so any feature module can inject NotificationService to emit
 * notifications without importing this module (and without import cycles).
 */
@Global()
@Module({
  imports: [TypeOrmModule.forFeature([Notification, NotificationRule, PushSubscription, SystemSetting, ScheduledJobRun])],
  controllers: [NotificationController, NotificationRuleController, NotificationLogController],
  providers: [NotificationService, NotificationRuleService, HrNotifications, SalesNotifications, InventoryNotifications, StockAuditNotifications, ManufacturingNotifications, NotificationLogService, WebPushService, DailyNotifications, NotificationScheduler, FinanceNotifications, PayrollNotifications, SecurityNotifications],
  exports: [NotificationService, NotificationRuleService, HrNotifications, SalesNotifications, InventoryNotifications, StockAuditNotifications, ManufacturingNotifications, WebPushService, FinanceNotifications, PayrollNotifications, SecurityNotifications],
})
export class NotificationModule {}
