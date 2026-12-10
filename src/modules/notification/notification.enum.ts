/** Visual weight of a notification (drives the icon/colour in the bell). */
export enum NotificationSeverity {
  INFO = 'info',
  SUCCESS = 'success',
  WARNING = 'warning',
  DANGER = 'danger',
}

/**
 * Every notification kind the system emits. Stable string — stored on the row
 * and on the admin rule (`notification_rules.type`), used by the FE for the icon.
 * Convention: `<area>.<event>`.
 */
export enum NotificationType {
  /** Free-form / manual notification. */
  SYSTEM = 'system.message',

  // ── HR: leave requests ──
  LEAVE_REQUEST_CREATED = 'leave_request.created',
  LEAVE_REQUEST_WITHDRAWN = 'leave_request.withdrawn',
  LEAVE_REQUEST_DECIDED = 'leave_request.decided',

  // ── HR: work permissions (مأمورية / إذن شخصي) ──
  WORK_PERMISSION_CREATED = 'work_permission.created',
  WORK_PERMISSION_WITHDRAWN = 'work_permission.withdrawn',
  WORK_PERMISSION_DECIDED = 'work_permission.decided',

  // ── HR: employee requests (advance, certificate, …) ──
  HR_REQUEST_CREATED = 'hr_request.created',
  HR_REQUEST_WITHDRAWN = 'hr_request.withdrawn',
  HR_REQUEST_UPDATED = 'hr_request.updated',

  // ── Sales ──
  SALES_INVOICE_POSTED = 'sales_invoice.posted',
  SALES_INVOICE_REVERSED = 'sales_invoice.reversed',
  QUICK_SALE_POSTED = 'quick_sale.posted',
  CUSTOMER_CREDIT_LIMIT = 'customer.credit_limit',
  SALES_DELIVERY_CONFIRMED = 'sales_delivery.confirmed',
  SALES_DELIVERY_CANCELLED = 'sales_delivery.cancelled',
  SALES_DELIVERY_REVERSED = 'sales_delivery.reversed',
  SALES_DELIVERY_DATE_CHANGED = 'sales_delivery.date_changed',
  SALES_RETURN_POSTED = 'sales_return.posted',
  SALES_RETURN_REVERSED = 'sales_return.reversed',
  SALES_COMMISSION_EARNED = 'sales_commission.earned',

  // ── Purchases ──
  PURCHASE_INVOICE_POSTED = 'purchase_invoice.posted',
  PURCHASE_INVOICE_REVERSED = 'purchase_invoice.reversed',
  PURCHASE_RETURN_POSTED = 'purchase_return.posted',
  PURCHASE_RETURN_REVERSED = 'purchase_return.reversed',

  // ── Manufacturing ──
  MANUFACTURING_ORDER_CREATED = 'manufacturing_order.created',
  MANUFACTURING_ORDER_STARTED = 'manufacturing_order.started',
  MANUFACTURING_ORDER_PRODUCED = 'manufacturing_order.produced',
  MANUFACTURING_ORDER_PRODUCTION_REVERSED = 'manufacturing_order.production_reversed',
  MANUFACTURING_ORDER_CANCELLED = 'manufacturing_order.cancelled',
  MANUFACTURING_STAGE_STARTED = 'manufacturing_stage.started',
  MANUFACTURING_STAGE_COMPLETED = 'manufacturing_stage.completed',
  MANUFACTURING_STAGE_UNDONE = 'manufacturing_stage.undone',
  MANUFACTURING_STAGES_DONE = 'manufacturing_stage.all_done',
  MANUFACTURING_WAGE_RECORDED = 'manufacturing_wage.recorded',

  // ── Daily (scheduled) ──
  DAILY_SUMMARY = 'daily.summary',
  DAILY_DELIVERIES = 'daily.deliveries',
  DAILY_MANUFACTURING_LATE = 'daily.manufacturing_late',
  DAILY_DOCUMENTS = 'daily.documents',
  DAILY_STALE_DRAFTS = 'daily.stale_drafts',
  DAILY_ATTENDANCE_INCOMPLETE = 'daily.attendance_incomplete',
  DAILY_OVERDUE_CUSTOMERS = 'daily.overdue_customers',

  // ── Treasury ──
  VOUCHER_RECEIPT_POSTED = 'voucher.receipt_posted',
  VOUCHER_PAYMENT_POSTED = 'voucher.payment_posted',
  VOUCHER_REVERSED = 'voucher.reversed',
  CUSTOMER_SETTLED = 'customer.settled',

  // ── Accounting ──
  JOURNAL_ENTRY_REVERSED = 'journal_entry.reversed',
  ACCOUNTING_PERIOD_CLOSED = 'accounting_period.closed',
  ACCOUNTING_PERIOD_REOPENED = 'accounting_period.reopened',
  FISCAL_YEAR_CLOSED = 'fiscal_year.closed',
  FISCAL_YEAR_REOPENED = 'fiscal_year.reopened',

  // ── HR: payroll, custody, attendance, employee status ──
  PAYROLL_APPROVED = 'payroll.approved',
  PAYROLL_PAID = 'payroll.paid',
  PAYROLL_REVERSED = 'payroll.reversed',
  SALARY_PAID = 'salary.paid',
  CUSTODY_POSTED = 'custody.posted',
  CUSTODY_SETTLED = 'custody.settled',
  ATTENDANCE_PUNCH_REJECTED = 'attendance.punch_rejected',
  ATTENDANCE_PUNCH_REVIEWED = 'attendance.punch_reviewed',
  ATTENDANCE_PUNCH_SUSPICIOUS = 'attendance.punch_suspicious',
  EMPLOYEE_STATUS_CHANGED = 'employee.status_changed',

  // ── Security ──
  USER_CREATED = 'user.created',
  USER_LOCK_CHANGED = 'user.lock_changed',
  USER_ACTIVE_CHANGED = 'user.active_changed',
  USER_PASSWORD_RESET = 'user.password_reset',
  ROLE_PERMISSIONS_CHANGED = 'role.permissions_changed',

  // ── Inventory ──
  STOCK_TRANSFER_POSTED = 'stock_transfer.posted',
  STOCK_TRANSFER_REVERSED = 'stock_transfer.reversed',
  INVENTORY_ADJUSTMENT_POSTED = 'inventory_adjustment.posted',
  INVENTORY_ADJUSTMENT_REVERSED = 'inventory_adjustment.reversed',
  STOCK_REORDER = 'stock.reorder',
  STOCK_OUT = 'stock.out',

  // ── Stock audit (جرد المخزون) ──
  STOCK_AUDIT_ASSIGNED = 'stock_audit.assigned',
  STOCK_AUDIT_RETURNED = 'stock_audit.returned',
  STOCK_AUDIT_SUBMITTED = 'stock_audit.submitted',
  STOCK_AUDIT_APPROVED = 'stock_audit.approved',
  STOCK_AUDIT_REVERSED = 'stock_audit.reversed',
}
