import { NotificationType } from './notification.enum';

/**
 * The notification events an administrator can configure («إعدادات الإشعارات»).
 * Defined in code (like the permission catalog); `notification_rules` only stores
 * the admin's overrides — a missing row means "use the defaults below".
 */
export interface NotificationEventDef {
  type: NotificationType;
  group: string;
  labelAr: string;
  descriptionAr: string;
  /** Users holding ANY of these handle the event (the "permission holders" audience). */
  permissions: string[];
  /** The event is about one employee, who can be told in «بوابة الموظف». */
  employeeAudience: boolean;
  /** Whether staff (ERP users) get a version of this notification at all. */
  staffAudience: boolean;
  defaults: {
    enabled: boolean;
    notifyPermissionHolders: boolean;
    notifyEmployee: boolean;
    branchScoped: boolean;
  };
}

export interface NotificationGroupDef {
  group: string;
  /** The module (top-level tab) the group belongs to. */
  module: string;
  labelAr: string;
}

export interface NotificationModuleDef {
  module: string;
  labelAr: string;
  /** Flaticon class for the module tab. */
  icon: string;
}

/** Top level of «إعدادات الإشعارات» — one tab per ERP module. */
export const NOTIFICATION_MODULES: NotificationModuleDef[] = [
  { module: 'hr', labelAr: 'الموارد البشرية', icon: 'fi fi-rr-users-alt' },
];

export const NOTIFICATION_GROUPS: NotificationGroupDef[] = [
  { group: 'hr_leave', module: 'hr', labelAr: 'الإجازات' },
  { group: 'hr_permission', module: 'hr', labelAr: 'الأذونات (مأمورية / شخصي)' },
  { group: 'hr_request', module: 'hr', labelAr: 'طلبات الموظفين' },
];

const STAFF_ON = { enabled: true, notifyPermissionHolders: true, notifyEmployee: false, branchScoped: true };
const EMPLOYEE_ON = { enabled: true, notifyPermissionHolders: false, notifyEmployee: true, branchScoped: true };

export const NOTIFICATION_CATALOG: NotificationEventDef[] = [
  // ── leave ──
  {
    type: NotificationType.LEAVE_REQUEST_CREATED,
    group: 'hr_leave',
    labelAr: 'طلب إجازة جديد',
    descriptionAr: 'عندما يرسل موظف طلب إجازة من البوابة، أو تسجّله الموارد البشرية دون اعتماد',
    permissions: ['leaves.approve'],
    employeeAudience: false,
    staffAudience: true,
    defaults: STAFF_ON,
  },
  {
    type: NotificationType.LEAVE_REQUEST_WITHDRAWN,
    group: 'hr_leave',
    labelAr: 'سحب طلب إجازة',
    descriptionAr: 'عندما يسحب الموظف طلب إجازة قبل البت فيه',
    permissions: ['leaves.approve'],
    employeeAudience: false,
    staffAudience: true,
    defaults: STAFF_ON,
  },
  {
    type: NotificationType.LEAVE_REQUEST_DECIDED,
    group: 'hr_leave',
    labelAr: 'قرار على طلب إجازة',
    descriptionAr: 'عند الموافقة على طلب إجازة أو رفضه أو إلغائه',
    permissions: ['leaves.approve'],
    employeeAudience: true,
    staffAudience: true,
    defaults: EMPLOYEE_ON,
  },
  // ── work permissions ──
  {
    type: NotificationType.WORK_PERMISSION_CREATED,
    group: 'hr_permission',
    labelAr: 'طلب إذن جديد',
    descriptionAr: 'عندما يرسل موظف طلب مأمورية أو إذن شخصي، أو تسجّله الموارد البشرية دون اعتماد',
    permissions: ['work_permissions.approve'],
    employeeAudience: false,
    staffAudience: true,
    defaults: STAFF_ON,
  },
  {
    type: NotificationType.WORK_PERMISSION_WITHDRAWN,
    group: 'hr_permission',
    labelAr: 'سحب طلب إذن',
    descriptionAr: 'عندما يسحب الموظف طلب إذن قبل البت فيه',
    permissions: ['work_permissions.approve'],
    employeeAudience: false,
    staffAudience: true,
    defaults: STAFF_ON,
  },
  {
    type: NotificationType.WORK_PERMISSION_DECIDED,
    group: 'hr_permission',
    labelAr: 'قرار على طلب إذن',
    descriptionAr: 'عند الموافقة على طلب إذن أو رفضه أو إلغائه',
    permissions: ['work_permissions.approve'],
    employeeAudience: true,
    staffAudience: true,
    defaults: EMPLOYEE_ON,
  },
  // ── HR requests ──
  {
    type: NotificationType.HR_REQUEST_CREATED,
    group: 'hr_request',
    labelAr: 'طلب جديد من موظف',
    descriptionAr: 'عندما يرسل موظف طلباً للموارد البشرية (سلفة، شهادة، تصحيح بصمة، شكوى…)',
    permissions: ['hr_requests.manage'],
    employeeAudience: false,
    staffAudience: true,
    defaults: STAFF_ON,
  },
  {
    type: NotificationType.HR_REQUEST_WITHDRAWN,
    group: 'hr_request',
    labelAr: 'سحب طلب موظف',
    descriptionAr: 'عندما يسحب الموظف طلبه قبل أن تبدأ الموارد البشرية فيه',
    permissions: ['hr_requests.manage'],
    employeeAudience: false,
    staffAudience: true,
    defaults: STAFF_ON,
  },
  {
    type: NotificationType.HR_REQUEST_UPDATED,
    group: 'hr_request',
    labelAr: 'تحديث على طلب موظف',
    descriptionAr: 'عند تغيير حالة الطلب أو الرد عليه — ومنها اعتماد السلفة وصرفها أو إلغاؤها',
    permissions: ['hr_requests.manage'],
    employeeAudience: true,
    staffAudience: true,
    defaults: EMPLOYEE_ON,
  },
];

const BY_TYPE = new Map(NOTIFICATION_CATALOG.map((d) => [d.type as string, d]));

export function notificationEventDef(type: string): NotificationEventDef | undefined {
  return BY_TYPE.get(type);
}
