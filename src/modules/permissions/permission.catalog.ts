/**
 * The single source of truth for every permission the system recognises.
 *
 * A permission key is `<module>.<action>` (e.g. `sales_invoices.post`). The
 * catalog is defined in code — not the database — so it is versioned with the
 * app and drives both the backend guard and the frontend permission matrix.
 * A `role_permissions` row simply stores one granted key per role.
 */

export enum PermissionAction {
  VIEW = 'view',
  CREATE = 'create',
  EDIT = 'edit',
  DELETE = 'delete',
  POST = 'post',
  REVERSE = 'reverse',
  MANAGE = 'manage',
  APPROVE = 'approve',
  PAY = 'pay',
  // ── contracts workflow ──
  REVIEW = 'review',
  PRINT = 'print',
  UPLOAD_SIGNED = 'upload_signed',
  CONFIRM = 'confirm',
  CANCEL = 'cancel',
  CHANGE_REQUEST = 'change_request',
  MANAGE_TEMPLATES = 'manage_templates',
  VIEW_COST = 'view_cost',
  // ── stock audit ──
  COUNT = 'count',
  EXPORT = 'export',
}

export const PERMISSION_ACTION_LABELS: Record<PermissionAction, string> = {
  [PermissionAction.VIEW]: 'عرض',
  [PermissionAction.CREATE]: 'إنشاء',
  [PermissionAction.EDIT]: 'تعديل',
  [PermissionAction.DELETE]: 'حذف',
  [PermissionAction.POST]: 'ترحيل',
  [PermissionAction.REVERSE]: 'عكس',
  [PermissionAction.MANAGE]: 'إدارة',
  [PermissionAction.APPROVE]: 'اعتماد',
  [PermissionAction.PAY]: 'صرف',
  [PermissionAction.REVIEW]: 'مراجعة',
  [PermissionAction.PRINT]: 'طباعة',
  [PermissionAction.UPLOAD_SIGNED]: 'رفع النسخة الموقّعة',
  [PermissionAction.CONFIRM]: 'تأكيد',
  [PermissionAction.CANCEL]: 'إلغاء',
  [PermissionAction.CHANGE_REQUEST]: 'طلب تعديل',
  [PermissionAction.MANAGE_TEMPLATES]: 'إدارة القوالب',
  [PermissionAction.VIEW_COST]: 'عرض التكلفة',
  [PermissionAction.COUNT]: 'العدّ والتسليم',
  [PermissionAction.EXPORT]: 'تنزيل / رفع Excel',
};

export interface PermissionModuleDef {
  /** Stable module key — the first half of every permission key. */
  module: string;
  labelAr: string;
  actions: PermissionAction[];
}

export interface PermissionGroupDef {
  group: string;
  labelAr: string;
  modules: PermissionModuleDef[];
}

const A = PermissionAction;
/** Full document lifecycle (draft CRUD → post → reverse). */
const DOC = [A.VIEW, A.CREATE, A.EDIT, A.DELETE, A.POST, A.REVERSE];
/** Plain master record (no posting). */
const CRUD = [A.VIEW, A.CREATE, A.EDIT, A.DELETE];

export const PERMISSION_CATALOG: PermissionGroupDef[] = [
  {
    // One permission per dashboard tab, plus the AI assistant. A tab's data
    // endpoints also need the permission of the area they read.
    group: 'dashboards',
    labelAr: 'لوحة التحكم والمساعد الذكي',
    modules: [
      {
        module: 'financial_center',
        labelAr: 'مركز التحليل المالي (لوحة التحكم)',
        actions: [A.VIEW],
      },
      {
        module: 'sales_dashboard',
        labelAr: 'لوحة المبيعات (لوحة التحكم)',
        actions: [A.VIEW],
      },
      {
        module: 'purchase_dashboard',
        labelAr: 'لوحة المشتريات (لوحة التحكم)',
        actions: [A.VIEW],
      },
      {
        module: 'inventory_dashboard',
        labelAr: 'لوحة المخزون (لوحة التحكم)',
        actions: [A.VIEW],
      },
      {
        module: 'manufacturing_dashboard',
        labelAr: 'لوحة التصنيع (لوحة التحكم)',
        actions: [A.VIEW],
      },
      {
        module: 'hr_dashboard',
        labelAr: 'لوحة الموارد البشرية (لوحة التحكم)',
        actions: [A.VIEW],
      },
      { module: 'ai_assistant', labelAr: 'المساعد الذكي', actions: [A.VIEW] },
    ],
  },
  {
    group: 'operations',
    labelAr: 'العمليات',
    modules: [
      { module: 'sales_invoices', labelAr: 'فواتير المبيعات', actions: DOC },
      { module: 'sales_deliveries', labelAr: 'أذون التسليم', actions: DOC },
      { module: 'sales_returns', labelAr: 'مردودات المبيعات', actions: DOC },
      {
        module: 'purchase_invoices',
        labelAr: 'فواتير المشتريات',
        actions: DOC,
      },
      {
        module: 'purchase_returns',
        labelAr: 'مردودات المشتريات',
        actions: DOC,
      },
      { module: 'vouchers', labelAr: 'سندات القبض والصرف', actions: DOC },
      { module: 'manufacturing', labelAr: 'أوامر التصنيع', actions: DOC },
      {
        module: 'manufacturing_stages',
        labelAr: 'مراحل التصنيع (القائمة)',
        actions: [A.VIEW, A.MANAGE],
      },
      {
        module: 'production_progress',
        labelAr: 'متابعة مراحل الإنتاج (مسؤول التشغيل)',
        actions: [A.MANAGE],
      },
    ],
  },
  {
    group: 'contracts',
    labelAr: 'العقود والطلبات الخاصة',
    modules: [
      {
        module: 'contracts',
        labelAr: 'عقود التفصيل',
        actions: [
          A.VIEW,
          A.CREATE,
          A.EDIT,
          A.REVIEW,
          A.PRINT,
          A.UPLOAD_SIGNED,
          A.CONFIRM,
          A.CANCEL,
          A.CHANGE_REQUEST,
          A.MANAGE_TEMPLATES,
          A.VIEW_COST,
        ],
      },
    ],
  },
  {
    group: 'inventory',
    labelAr: 'المخزون',
    modules: [
      { module: 'stock', labelAr: 'أرصدة وحركات المخزون', actions: [A.VIEW] },
      {
        module: 'inventory_adjustments',
        labelAr: 'تسويات المخزون',
        actions: DOC,
      },
      {
        module: 'stock_transfers',
        labelAr: 'التحويلات بين المخازن',
        actions: DOC,
      },
      {
        module: 'stock_audits',
        labelAr: 'جرد المخزون',
        actions: [A.VIEW, A.MANAGE, A.COUNT, A.APPROVE, A.REVERSE, A.EXPORT],
      },
    ],
  },
  {
    group: 'master_data',
    labelAr: 'البيانات الأساسية',
    modules: [
      { module: 'products', labelAr: 'المنتجات', actions: CRUD },
      {
        module: 'product_360',
        labelAr: 'نظرة 360° على المنتج',
        actions: [A.VIEW],
      },
      { module: 'customers', labelAr: 'العملاء', actions: CRUD },
      { module: 'suppliers', labelAr: 'الموردون', actions: CRUD },
      {
        module: 'product_catalog',
        labelAr: 'الوحدات والعلامات والفئات',
        actions: [A.VIEW, A.MANAGE],
      },
    ],
  },
  {
    group: 'hr',
    labelAr: 'الموارد البشرية',
    modules: [
      { module: 'employees', labelAr: 'الموظفون', actions: CRUD },
      {
        module: 'hr',
        labelAr: 'الأقسام والدرجات الوظيفية',
        actions: [A.VIEW, A.MANAGE],
      },
      {
        module: 'hr_documents',
        labelAr: 'مستندات الموظفين',
        actions: [A.VIEW, A.MANAGE],
      },
      {
        module: 'hr_salary',
        labelAr: 'رواتب الموظفين وبنود الراتب',
        actions: [A.VIEW, A.MANAGE],
      },
      {
        module: 'advances',
        labelAr: 'سلف الموظفين',
        actions: [
          A.VIEW,
          A.CREATE,
          A.EDIT,
          A.DELETE,
          A.APPROVE,
          A.POST,
          A.REVERSE,
        ],
      },
      { module: 'custody', labelAr: 'عُهد الموظفين', actions: DOC },
      {
        module: 'payroll',
        labelAr: 'مسير الرواتب',
        actions: [A.VIEW, A.CREATE, A.DELETE, A.APPROVE, A.PAY, A.REVERSE],
      },
      {
        module: 'manufacturing_wages',
        labelAr: 'أجور التصنيع للعمال',
        actions: [A.VIEW, A.PAY, A.REVERSE],
      },
      {
        module: 'attendance',
        labelAr: 'الحضور والانصراف',
        actions: [A.VIEW, A.MANAGE],
      },
      {
        module: 'leaves',
        labelAr: 'إجازات الموظفين',
        actions: [A.VIEW, A.CREATE, A.APPROVE, A.MANAGE],
      },
      {
        module: 'hr_requests',
        labelAr: 'طلبات الموظفين',
        actions: [A.VIEW, A.MANAGE],
      },
      {
        module: 'work_permissions',
        labelAr: 'أذونات الموظفين (مأمورية / شخصي)',
        actions: [A.VIEW, A.CREATE, A.APPROVE, A.MANAGE],
      },
    ],
  },
  {
    group: 'accounting',
    labelAr: 'المحاسبة والتقارير',
    modules: [
      { module: 'journal_entries', labelAr: 'القيود اليومية', actions: DOC },
      {
        module: 'opening_balances',
        labelAr: 'الأرصدة الافتتاحية',
        actions: [A.VIEW, A.CREATE, A.EDIT, A.POST],
      },
      { module: 'chart_of_accounts', labelAr: 'شجرة الحسابات', actions: CRUD },
      { module: 'cost_centers', labelAr: 'مراكز التكلفة', actions: CRUD },
      {
        module: 'cost_allocation',
        labelAr: 'توزيع المصاريف على مراكز التكلفة',
        actions: DOC,
      },
      {
        module: 'accounting_settings',
        labelAr: 'إعدادات المحاسبة',
        actions: [A.VIEW, A.EDIT],
      },
      {
        module: 'code_settings',
        labelAr: 'إعدادات توليد الأكواد',
        actions: [A.VIEW, A.EDIT],
      },
    ],
  },
  {
    // One permission per report page (replaces the single «التقارير المالية»).
    group: 'reports',
    labelAr: 'التقارير',
    modules: [
      {
        module: 'report_profit_loss',
        labelAr: 'الأرباح والخسائر',
        actions: [A.VIEW],
      },
      {
        module: 'report_product_income',
        labelAr: 'دخل المنتجات',
        actions: [A.VIEW],
      },
      {
        module: 'report_product_sales_detail',
        labelAr: 'دخل المنتجات التفصيلي',
        actions: [A.VIEW],
      },
      {
        module: 'report_delivered_items',
        labelAr: 'المنتجات المُسلَّمة التفصيلي',
        actions: [A.VIEW],
      },
      {
        module: 'report_general_ledger',
        labelAr: 'الأستاذ العام',
        actions: [A.VIEW],
      },
      {
        module: 'report_trial_balance',
        labelAr: 'ميزان المراجعة',
        actions: [A.VIEW],
      },
      {
        module: 'report_income_statement',
        labelAr: 'قائمة الدخل',
        actions: [A.VIEW],
      },
      {
        module: 'report_balance_sheet',
        labelAr: 'الميزانية العمومية',
        actions: [A.VIEW],
      },
      {
        module: 'report_treasury',
        labelAr: 'تقرير الخزائن',
        actions: [A.VIEW],
      },
      {
        module: 'report_cost_centers',
        labelAr: 'تقارير مراكز التكلفة',
        actions: [A.VIEW],
      },
      {
        module: 'report_commissions',
        labelAr: 'عمولات الموظفين',
        actions: [A.VIEW],
      },
    ],
  },
  {
    group: 'administration',
    labelAr: 'الإعدادات والإدارة',
    modules: [
      {
        module: 'company',
        labelAr: 'بيانات الشركة',
        actions: [A.VIEW, A.EDIT],
      },
      { module: 'branches', labelAr: 'الفروع', actions: [A.VIEW, A.MANAGE] },
      { module: 'warehouses', labelAr: 'المخازن', actions: [A.VIEW, A.MANAGE] },
      { module: 'treasuries', labelAr: 'الخزائن', actions: [A.VIEW, A.MANAGE] },
      {
        module: 'bank_accounts',
        labelAr: 'الحسابات البنكية',
        actions: [A.VIEW, A.MANAGE],
      },
      {
        module: 'fiscal_years',
        labelAr: 'السنوات المالية والفترات',
        actions: [A.VIEW, A.MANAGE],
      },
      { module: 'users', labelAr: 'المستخدمون', actions: CRUD },
      { module: 'roles', labelAr: 'الأدوار والصلاحيات', actions: CRUD },
      {
        module: 'notification_settings',
        labelAr: 'إعدادات الإشعارات',
        actions: [A.VIEW, A.EDIT],
      },
      {
        module: 'notification_log',
        labelAr: 'سجل الإشعارات',
        actions: [A.VIEW],
      },
      // Data-scope override: holders see data across ALL branches instead of
      // being restricted to their own branch. ADMIN bypasses this implicitly.
      {
        module: 'all_branches',
        labelAr: 'الوصول لبيانات كل الفروع',
        actions: [A.VIEW],
      },
    ],
  },
];

/** The view key of every report page. */
export const REPORT_PERMISSION_KEYS: string[] = PERMISSION_CATALOG.find(
  (g) => g.group === 'reports',
)!.modules.map((m) => `${m.module}.view`);

/** Every valid permission key, flattened from the catalog. */
export const ALL_PERMISSION_KEYS: string[] = PERMISSION_CATALOG.flatMap((g) =>
  g.modules.flatMap((m) => m.actions.map((a) => `${m.module}.${a}`)),
);

const PERMISSION_KEY_SET = new Set(ALL_PERMISSION_KEYS);

/** True when `key` is a recognised `<module>.<action>` permission. */
export function isValidPermissionKey(key: string): boolean {
  return PERMISSION_KEY_SET.has(key);
}

/** Filter an arbitrary list down to the keys that exist in the catalog. */
export function sanitizePermissionKeys(keys: string[]): string[] {
  return [...new Set(keys)].filter((k) => PERMISSION_KEY_SET.has(k));
}
