import { NotificationType } from './notification.enum';
import { SUPER_ADMIN_ROLE_CODE } from '../permissions/permissions.service';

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
    /** Roles (by code) that receive it out of the box, shown as removable extra roles. */
    roleCodes?: string[];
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
  { module: 'sales', labelAr: 'المبيعات', icon: 'fi fi-rr-shopping-bag' },
  { module: 'purchases', labelAr: 'المشتريات', icon: 'fi fi-rr-shopping-cart' },
  { module: 'inventory', labelAr: 'المخزون', icon: 'fi fi-rr-boxes' },
  { module: 'manufacturing', labelAr: 'التصنيع', icon: 'fi fi-rr-tools' },
  { module: 'treasury', labelAr: 'الخزينة والسندات', icon: 'fi fi-rr-wallet' },
  { module: 'accounting', labelAr: 'المحاسبة', icon: 'fi fi-rr-calculator' },
  { module: 'security', labelAr: 'المستخدمين والأمان', icon: 'fi fi-rr-shield-check' },
  { module: 'daily', labelAr: 'التنبيهات اليومية', icon: 'fi fi-rr-calendar-clock' },
];

export const NOTIFICATION_GROUPS: NotificationGroupDef[] = [
  { group: 'hr_leave', module: 'hr', labelAr: 'الإجازات' },
  { group: 'hr_permission', module: 'hr', labelAr: 'الأذونات (مأمورية / شخصي)' },
  { group: 'hr_request', module: 'hr', labelAr: 'طلبات الموظفين' },
  { group: 'hr_payroll', module: 'hr', labelAr: 'الرواتب' },
  { group: 'hr_custody', module: 'hr', labelAr: 'العُهد' },
  { group: 'hr_attendance', module: 'hr', labelAr: 'الحضور والانصراف' },
  { group: 'hr_employee', module: 'hr', labelAr: 'بيانات الموظفين' },
  { group: 'sales_invoice', module: 'sales', labelAr: 'فواتير المبيعات' },
  { group: 'sales_delivery', module: 'sales', labelAr: 'التسليم' },
  { group: 'sales_return', module: 'sales', labelAr: 'مردودات المبيعات' },
  { group: 'sales_commission', module: 'sales', labelAr: 'عمولات البائعين' },
  { group: 'purchase_invoice', module: 'purchases', labelAr: 'فواتير المشتريات' },
  { group: 'purchase_return', module: 'purchases', labelAr: 'مردودات المشتريات' },
  { group: 'stock_transfer', module: 'inventory', labelAr: 'التحويلات بين المخازن' },
  { group: 'inventory_adjustment', module: 'inventory', labelAr: 'تسويات المخزون' },
  { group: 'stock_level', module: 'inventory', labelAr: 'مستوى المخزون' },
  { group: 'stock_audit', module: 'inventory', labelAr: 'جرد المخزون' },
  { group: 'manufacturing_order', module: 'manufacturing', labelAr: 'أوامر التصنيع' },
  { group: 'manufacturing_stage', module: 'manufacturing', labelAr: 'مراحل التصنيع' },
  { group: 'manufacturing_wage', module: 'manufacturing', labelAr: 'أجور العمال' },
  { group: 'daily_summary', module: 'daily', labelAr: 'ملخص اليوم' },
  { group: 'daily_followup', module: 'daily', labelAr: 'متابعة يومية' },
  { group: 'voucher', module: 'treasury', labelAr: 'سندات القبض والصرف' },
  { group: 'customer_balance', module: 'treasury', labelAr: 'أرصدة العملاء' },
  { group: 'journal_entry', module: 'accounting', labelAr: 'القيود' },
  { group: 'fiscal_period', module: 'accounting', labelAr: 'الفترات والسنوات المالية' },
  { group: 'users', module: 'security', labelAr: 'المستخدمين' },
  { group: 'roles', module: 'security', labelAr: 'الأدوار والصلاحيات' },
];

const STAFF_ON = { enabled: true, notifyPermissionHolders: true, notifyEmployee: false, branchScoped: true };
const EMPLOYEE_ON = { enabled: true, notifyPermissionHolders: false, notifyEmployee: true, branchScoped: true };
/** Sales / purchases / stock: the admin only, until the administrator widens it. */
const ADMIN_ONLY = { enabled: true, notifyPermissionHolders: false, notifyEmployee: false, branchScoped: true, roleCodes: [SUPER_ADMIN_ROLE_CODE] };
const ADMIN_ONLY_OFF = { ...ADMIN_ONLY, enabled: false };
/** Company-wide events (users, fiscal periods) — not tied to a branch. */
const ADMIN_ONLY_GLOBAL = { ...ADMIN_ONLY, branchScoped: false };

const staffEvent = (
  type: NotificationType,
  group: string,
  labelAr: string,
  descriptionAr: string,
  permissions: string[],
  defaults: NotificationEventDef['defaults'] = ADMIN_ONLY,
): NotificationEventDef => ({ type, group, labelAr, descriptionAr, permissions, employeeAudience: false, staffAudience: true, defaults });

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

  // ── sales invoices ──
  staffEvent(NotificationType.SALES_INVOICE_POSTED, 'sales_invoice', 'فاتورة بيع مرحّلة', 'عند ترحيل فاتورة بيع — العميل والقيمة وطريقة الدفع', ['sales_invoices.post']),
  staffEvent(NotificationType.SALES_INVOICE_REVERSED, 'sales_invoice', 'عكس فاتورة بيع', 'عند عكس فاتورة بيع مرحّلة، مع السبب', ['sales_invoices.reverse']),
  staffEvent(NotificationType.QUICK_SALE_POSTED, 'sales_invoice', 'بيع سريع', 'عند تسجيل عملية بيع سريع (نقدي من المخزون)', ['sales_invoices.post'], ADMIN_ONLY_OFF),
  staffEvent(NotificationType.CUSTOMER_CREDIT_LIMIT, 'sales_invoice', 'تجاوز حد الائتمان', 'عندما يتجاوز رصيد العميل حد الائتمان المحدد له بعد فاتورة آجلة', ['sales_invoices.post']),
  // ── delivery ──
  staffEvent(NotificationType.SALES_DELIVERY_CONFIRMED, 'sales_delivery', 'تأكيد تسليم', 'عند تسليم بضاعة للعميل (جزئي أو كامل)', ['sales_deliveries.post']),
  staffEvent(NotificationType.SALES_DELIVERY_CANCELLED, 'sales_delivery', 'إلغاء بند تسليم', 'عند إلغاء بند لم يُسلَّم بعد (يعود من الفاتورة)', ['sales_deliveries.post']),
  staffEvent(NotificationType.SALES_DELIVERY_REVERSED, 'sales_delivery', 'عكس تسليم', 'عند عكس تسليم بند أو إذن تسليم كامل', ['sales_deliveries.reverse']),
  staffEvent(NotificationType.SALES_DELIVERY_DATE_CHANGED, 'sales_delivery', 'تغيير موعد التسليم', 'عند تعديل موعد التسليم المتوقع للعميل', ['sales_deliveries.edit']),
  // ── returns ──
  staffEvent(NotificationType.SALES_RETURN_POSTED, 'sales_return', 'مرتجع مبيعات مرحّل', 'عند ترحيل مرتجع مبيعات — القيمة المردودة للعميل', ['sales_returns.post']),
  staffEvent(NotificationType.SALES_RETURN_REVERSED, 'sales_return', 'عكس مرتجع مبيعات', 'عند عكس مرتجع مبيعات مرحّل', ['sales_returns.reverse']),
  // ── commissions (employee portal) ──
  {
    type: NotificationType.SALES_COMMISSION_EARNED,
    group: 'sales_commission',
    labelAr: 'عمولة على فاتورة',
    descriptionAr: 'يُبلَّغ البائع في «بوابة الموظف» عند ترحيل فاتورة له عمولة فيها',
    permissions: [],
    employeeAudience: true,
    staffAudience: false,
    defaults: { enabled: false, notifyPermissionHolders: false, notifyEmployee: true, branchScoped: true },
  },

  // ── purchases ──
  staffEvent(NotificationType.PURCHASE_INVOICE_POSTED, 'purchase_invoice', 'فاتورة مشتريات مرحّلة', 'عند ترحيل فاتورة مشتريات — المورد والقيمة (والمصاريف المحمّلة)', ['purchase_invoices.post']),
  staffEvent(NotificationType.PURCHASE_INVOICE_REVERSED, 'purchase_invoice', 'عكس فاتورة مشتريات', 'عند عكس فاتورة مشتريات مرحّلة، مع السبب', ['purchase_invoices.reverse']),
  staffEvent(NotificationType.PURCHASE_RETURN_POSTED, 'purchase_return', 'مرتجع مشتريات مرحّل', 'عند ترحيل مرتجع مشتريات للمورد', ['purchase_returns.post']),
  staffEvent(NotificationType.PURCHASE_RETURN_REVERSED, 'purchase_return', 'عكس مرتجع مشتريات', 'عند عكس مرتجع مشتريات مرحّل', ['purchase_returns.reverse']),

  // ── stock transfers / adjustments ──
  staffEvent(NotificationType.STOCK_TRANSFER_POSTED, 'stock_transfer', 'تحويل مخزني مرحّل', 'عند ترحيل تحويل بضاعة بين مخزنين — يصل لفرعي المخزنين', ['stock_transfers.post']),
  staffEvent(NotificationType.STOCK_TRANSFER_REVERSED, 'stock_transfer', 'عكس تحويل مخزني', 'عند عكس تحويل مرحّل، مع السبب', ['stock_transfers.reverse']),
  staffEvent(NotificationType.INVENTORY_ADJUSTMENT_POSTED, 'inventory_adjustment', 'تسوية مخزون مرحّلة', 'عند ترحيل تسوية (زيادة أو عجز) — الأصناف والقيمة', ['inventory_adjustments.post']),
  staffEvent(NotificationType.INVENTORY_ADJUSTMENT_REVERSED, 'inventory_adjustment', 'عكس تسوية مخزون', 'عند عكس تسوية مرحّلة، مع السبب', ['inventory_adjustments.reverse']),
  // ── stock audit: counters in the portal, approvers / managers in the ERP ──
  {
    type: NotificationType.STOCK_AUDIT_ASSIGNED,
    group: 'stock_audit',
    labelAr: 'تكليف بجرد مخزن',
    descriptionAr: 'يُبلَّغ الموظف في «بوابة الموظف» عند تكليفه بورقة جرد أو تعيينه مشرفاً لجرد فرع',
    permissions: [],
    employeeAudience: true,
    staffAudience: false,
    defaults: EMPLOYEE_ON,
  },
  {
    type: NotificationType.STOCK_AUDIT_RETURNED,
    group: 'stock_audit',
    labelAr: 'إرجاع ورقة جرد لإعادة العدّ',
    descriptionAr: 'يُبلَّغ المكلّفون بالورقة ومشرف الفرع في «بوابة الموظف» عند إرجاعها، مع السبب',
    permissions: [],
    employeeAudience: true,
    staffAudience: false,
    defaults: EMPLOYEE_ON,
  },
  staffEvent(NotificationType.STOCK_AUDIT_SUBMITTED, 'stock_audit', 'ورقة جرد بانتظار الاعتماد', 'عند تسليم ورقة جرد — لأصحاب صلاحية اعتماد الجرد في فرعها', ['stock_audits.approve'], STAFF_ON),
  staffEvent(NotificationType.STOCK_AUDIT_APPROVED, 'stock_audit', 'اعتماد ورقة جرد', 'عند اعتماد ورقة جرد وترحيل تسويتها — العجز والزيادة والصافي', ['stock_audits.manage'], STAFF_ON),
  staffEvent(NotificationType.STOCK_AUDIT_REVERSED, 'stock_audit', 'عكس ورقة جرد', 'عند عكس ورقة جرد معتمدة وتسويتها، مع السبب', ['stock_audits.manage']),

  // ── manufacturing orders ──
  staffEvent(NotificationType.MANUFACTURING_ORDER_CREATED, 'manufacturing_order', 'أمر تصنيع جديد', 'عند إنشاء أمر تصنيع — يدوياً أو تلقائياً من فاتورة بيع لصنف تصنيع', ['manufacturing.view']),
  staffEvent(NotificationType.MANUFACTURING_ORDER_STARTED, 'manufacturing_order', 'بدء تنفيذ أمر تصنيع', 'عند بدء التنفيذ (من النظام أو من «بوابة الموظف»)', ['manufacturing.view']),
  staffEvent(NotificationType.MANUFACTURING_ORDER_PRODUCED, 'manufacturing_order', 'أمر تصنيع جاهز', 'عند إنتاج الأمر ودخوله المخزن — جاهز للتسليم للعميل', ['manufacturing.view', 'sales_deliveries.post']),
  staffEvent(NotificationType.MANUFACTURING_ORDER_PRODUCTION_REVERSED, 'manufacturing_order', 'عكس إنتاج', 'عند عكس إنتاج أمر تصنيع، مع السبب', ['manufacturing.reverse']),
  staffEvent(NotificationType.MANUFACTURING_ORDER_CANCELLED, 'manufacturing_order', 'إلغاء أمر تصنيع', 'عند إلغاء أمر تصنيع', ['manufacturing.view']),
  // ── stages ──
  staffEvent(NotificationType.MANUFACTURING_STAGE_STARTED, 'manufacturing_stage', 'بدء مرحلة', 'عند بدء مرحلة من مراحل التصنيع', ['production_progress.manage'], ADMIN_ONLY_OFF),
  staffEvent(NotificationType.MANUFACTURING_STAGE_COMPLETED, 'manufacturing_stage', 'اكتمال مرحلة', 'عند إنهاء مرحلة — مع عدد المراحل المكتملة', ['production_progress.manage']),
  staffEvent(NotificationType.MANUFACTURING_STAGE_UNDONE, 'manufacturing_stage', 'تراجع عن مرحلة', 'عند التراجع عن مرحلة (إعادة فتحها)', ['production_progress.manage']),
  staffEvent(NotificationType.MANUFACTURING_STAGES_DONE, 'manufacturing_stage', 'اكتمال كل المراحل', 'عند إنهاء آخر مرحلة — الأمر جاهز للإنتاج والترحيل للمخزن', ['manufacturing.view']),
  // ── workers (employee portal) ──
  {
    type: NotificationType.MANUFACTURING_WAGE_RECORDED,
    group: 'manufacturing_wage',
    labelAr: 'تسجيل أجر عامل',
    descriptionAr: 'يُبلَّغ العامل في «بوابة الموظف» بالأجر المسجّل له عند إنهاء مرحلة',
    permissions: [],
    employeeAudience: true,
    staffAudience: false,
    defaults: { enabled: false, notifyPermissionHolders: false, notifyEmployee: true, branchScoped: true },
  },

  // ── daily (sent every morning by the server) ──
  staffEvent(NotificationType.DAILY_SUMMARY, 'daily_summary', 'ملخص الصباح', 'كل صباح: مبيعات ومرتجعات وتحصيلات ومدفوعات أمس، والتسليمات والإنتاج، وما يحتاج متابعة اليوم', ['sales_invoices.view']),
  staffEvent(NotificationType.DAILY_DELIVERIES, 'daily_followup', 'تسليمات مستحقة ومتأخرة', 'كل صباح: التسليمات المتأخرة عن موعدها والمستحقة اليوم وغداً', ['sales_deliveries.view']),
  staffEvent(NotificationType.DAILY_MANUFACTURING_LATE, 'daily_followup', 'أوامر تصنيع متأخرة', 'كل صباح: أوامر التصنيع التي تجاوزت موعد التسليم ولم تُنتَج، والمستحقة خلال يومين', ['manufacturing.view']),
  staffEvent(NotificationType.DAILY_DOCUMENTS, 'daily_followup', 'مستندات موظفين تنتهي', 'كل صباح: مستندات الموظفين المنتهية أو التي تنتهي خلال 30 يوماً (بطاقة، عقد…)', ['employees.view']),
  staffEvent(NotificationType.DAILY_STALE_DRAFTS, 'daily_followup', 'مسودات لم تُرحّل', 'كل صباح: الفواتير والسندات والتحويلات والتسويات المتروكة كمسودة أكثر من 3 أيام', ['sales_invoices.view']),

  staffEvent(NotificationType.DAILY_ATTENDANCE_INCOMPLETE, 'daily_followup', 'انصراف لم يُسجَّل', 'كل صباح: الموظفون الذين سجّلوا حضور أمس ولم يسجّلوا انصراف', ['attendance.view']),
  staffEvent(NotificationType.DAILY_OVERDUE_CUSTOMERS, 'daily_followup', 'عملاء متأخرون في السداد', 'كل صباح: العملاء الذين عليهم رصيد ولم يسدّدوا شيئاً خلال مدة السداد (30 يوماً إن لم تُحدَّد)', ['customers.view']),

  // ── HR: payroll ──
  staffEvent(NotificationType.PAYROLL_APPROVED, 'hr_payroll', 'اعتماد مسير رواتب', 'عند اعتماد مسير الرواتب وترحيل قيده — الصافي وعدد الموظفين', ['payroll.approve']),
  staffEvent(NotificationType.PAYROLL_PAID, 'hr_payroll', 'صرف رواتب', 'عند صرف رواتب مسير (كله أو جزء منه)', ['payroll.pay']),
  staffEvent(NotificationType.PAYROLL_REVERSED, 'hr_payroll', 'عكس مسير رواتب', 'عند عكس مسير معتمد، مع السبب', ['payroll.reverse']),
  {
    type: NotificationType.SALARY_PAID,
    group: 'hr_payroll',
    labelAr: 'تم صرف راتبك',
    descriptionAr: 'يُبلَّغ الموظف في «بوابة الموظف» بالمبلغ المصروف له عند صرف الرواتب',
    permissions: [],
    employeeAudience: true,
    staffAudience: false,
    defaults: { enabled: false, notifyPermissionHolders: false, notifyEmployee: true, branchScoped: true },
  },
  // ── HR: custody ──
  staffEvent(NotificationType.CUSTODY_POSTED, 'hr_custody', 'صرف عهدة', 'عند ترحيل عهدة لموظف — المبلغ والغرض', ['custody.post']),
  staffEvent(NotificationType.CUSTODY_SETTLED, 'hr_custody', 'تسوية عهدة', 'عند تسوية عهدة (رد نقدية أو مصروفات) — المتبقي عليها', ['custody.post']),
  // ── HR: attendance ──
  staffEvent(NotificationType.ATTENDANCE_PUNCH_SUSPICIOUS, 'hr_attendance', 'بصمة مشبوهة (احتمال موقع وهمي)', 'عندما تُقبل بصمة لكن عليها علامات تلاعب: خارج شبكة الفرع، نفس الإحداثيات بالضبط، انتقال غير منطقي، أو جهاز مستخدم لموظف آخر', ['attendance.manage']),
  staffEvent(NotificationType.ATTENDANCE_PUNCH_REJECTED, 'hr_attendance', 'رفض بصمة من البوابة', 'عندما تُرفض بصمة حضور/انصراف لأن الموظف خارج نطاق الفرع أو دقة الموقع ضعيفة', ['attendance.manage']),
  {
    type: NotificationType.ATTENDANCE_PUNCH_REVIEWED,
    group: 'hr_attendance',
    labelAr: 'مراجعة بصمة الموظف',
    descriptionAr: 'يُبلَّغ الموظف في «بوابة الموظف» عند اعتماد بصمته المرفوضة أو إلغاء بصمة له',
    permissions: [],
    employeeAudience: true,
    staffAudience: false,
    defaults: { enabled: false, notifyPermissionHolders: false, notifyEmployee: true, branchScoped: true },
  },
  // ── HR: employees ──
  staffEvent(NotificationType.EMPLOYEE_STATUS_CHANGED, 'hr_employee', 'تغيير حالة موظف', 'عند تغيير حالة الموظف (إجازة، استقالة، إنهاء خدمة، عودة للعمل)', ['employees.edit']),

  // ── treasury ──
  staffEvent(NotificationType.VOUCHER_RECEIPT_POSTED, 'voucher', 'سند قبض مرحّل', 'عند ترحيل سند قبض — الطرف والمبلغ والخزينة/البنك', ['vouchers.post']),
  staffEvent(NotificationType.VOUCHER_PAYMENT_POSTED, 'voucher', 'سند صرف مرحّل', 'عند ترحيل سند صرف — الطرف والمبلغ والخزينة/البنك', ['vouchers.post']),
  staffEvent(NotificationType.VOUCHER_REVERSED, 'voucher', 'عكس سند', 'عند عكس سند قبض أو صرف مرحّل، مع السبب', ['vouchers.reverse']),
  staffEvent(NotificationType.CUSTOMER_SETTLED, 'customer_balance', 'عميل سدّد رصيده', 'عندما يصبح رصيد العميل صفراً بعد سند قبض', ['vouchers.post']),

  // ── accounting ──
  staffEvent(NotificationType.JOURNAL_ENTRY_REVERSED, 'journal_entry', 'عكس قيد', 'عند عكس قيد يومية مرحّل، مع السبب', ['journal_entries.reverse']),
  staffEvent(NotificationType.ACCOUNTING_PERIOD_CLOSED, 'fiscal_period', 'إغلاق فترة محاسبية', 'عند إغلاق فترة محاسبية (شهر)', ['fiscal_years.manage'], ADMIN_ONLY_GLOBAL),
  staffEvent(NotificationType.ACCOUNTING_PERIOD_REOPENED, 'fiscal_period', 'إعادة فتح فترة محاسبية', 'عند إعادة فتح فترة مغلقة', ['fiscal_years.manage'], ADMIN_ONLY_GLOBAL),
  staffEvent(NotificationType.FISCAL_YEAR_CLOSED, 'fiscal_period', 'إقفال سنة مالية', 'عند إقفال السنة المالية', ['fiscal_years.manage'], ADMIN_ONLY_GLOBAL),
  staffEvent(NotificationType.FISCAL_YEAR_REOPENED, 'fiscal_period', 'إعادة فتح سنة مالية', 'عند إعادة فتح سنة مالية مقفلة', ['fiscal_years.manage'], ADMIN_ONLY_GLOBAL),

  // ── security ──
  staffEvent(NotificationType.USER_CREATED, 'users', 'مستخدم جديد', 'عند إضافة مستخدم للنظام', ['users.create'], ADMIN_ONLY_GLOBAL),
  staffEvent(NotificationType.USER_LOCK_CHANGED, 'users', 'قفل / إلغاء قفل مستخدم', 'عند قفل حساب مستخدم أو إلغاء قفله', ['users.edit'], ADMIN_ONLY_GLOBAL),
  staffEvent(NotificationType.USER_ACTIVE_CHANGED, 'users', 'تفعيل / تعطيل مستخدم', 'عند تعطيل مستخدم أو إعادة تفعيله', ['users.edit'], ADMIN_ONLY_GLOBAL),
  staffEvent(NotificationType.USER_PASSWORD_RESET, 'users', 'إعادة تعيين كلمة مرور', 'عندما يعيد مدير تعيين كلمة مرور مستخدم', ['users.edit'], ADMIN_ONLY_GLOBAL),
  staffEvent(NotificationType.ROLE_PERMISSIONS_CHANGED, 'roles', 'تعديل صلاحيات دور', 'عند تعديل صلاحيات دور — يؤثر على كل مستخدمي الدور', ['roles.edit'], ADMIN_ONLY_GLOBAL),

  // ── stock level ──
  staffEvent(NotificationType.STOCK_REORDER, 'stock_level', 'وصول منتج لحد إعادة الطلب', 'بعد بيع أو تسليم أو مرتجع مشتريات أو تحويل أو تسوية يجعل رصيد المنتج في المخزن عند حد إعادة الطلب أو أقل (مرة يومياً لكل منتج ومخزن)', ['stock.view']),
  staffEvent(NotificationType.STOCK_OUT, 'stock_level', 'نفاد منتج من مخزن', 'عندما يصبح رصيد المنتج في المخزن صفراً أو أقل (مرة يومياً لكل منتج ومخزن)', ['stock.view']),
];

const BY_TYPE = new Map(NOTIFICATION_CATALOG.map((d) => [d.type as string, d]));

export function notificationEventDef(type: string): NotificationEventDef | undefined {
  return BY_TYPE.get(type);
}
