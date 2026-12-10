/** Audit header: draft → in_progress (first sheet started) → completed / cancelled. */
export enum StockAuditStatus {
  DRAFT = 'draft',
  IN_PROGRESS = 'in_progress',
  COMPLETED = 'completed',
  CANCELLED = 'cancelled',
}

/**
 * One warehouse sheet:
 * pending → counting (snapshot) → submitted → approved (adjustment posted) → reversed.
 * A submitted sheet can be returned to counting; any sheet before approval can be cancelled.
 */
export enum StockAuditSheetStatus {
  PENDING = 'pending',
  COUNTING = 'counting',
  SUBMITTED = 'submitted',
  APPROVED = 'approved',
  REVERSED = 'reversed',
  CANCELLED = 'cancelled',
}

/** Sheets still open — a warehouse can be in only one of them at a time. */
export const OPEN_SHEET_STATUSES = [StockAuditSheetStatus.PENDING, StockAuditSheetStatus.COUNTING, StockAuditSheetStatus.SUBMITTED];

export enum StockAuditLineStatus {
  PENDING = 'pending',
  COUNTED = 'counted',
  /** Sent back by the approver for a recount. */
  RECOUNT = 'recount',
}

export enum StockAuditEntryMode {
  SET = 'set',
  ADD = 'add',
}

export enum StockAuditEntrySource {
  ERP = 'erp',
  PORTAL = 'portal',
  EXCEL = 'excel',
  SCAN = 'scan',
}

/** D10 — why a counted quantity differs from the system. */
export enum StockAuditReason {
  DAMAGE = 'damage',
  LOSS = 'loss',
  RECORDING_ERROR = 'recording_error',
  UNRECORDED_RECEIPT = 'unrecorded_receipt',
  UNRECORDED_ISSUE = 'unrecorded_issue',
  COUNT_ERROR = 'count_error',
  OTHER = 'other',
}

export const STOCK_AUDIT_REASON_LABELS: Record<StockAuditReason, string> = {
  [StockAuditReason.DAMAGE]: 'تلف',
  [StockAuditReason.LOSS]: 'فقد / سرقة',
  [StockAuditReason.RECORDING_ERROR]: 'خطأ تسجيل',
  [StockAuditReason.UNRECORDED_RECEIPT]: 'استلام غير مسجّل',
  [StockAuditReason.UNRECORDED_ISSUE]: 'صرف غير مسجّل',
  [StockAuditReason.COUNT_ERROR]: 'خطأ عدّ',
  [StockAuditReason.OTHER]: 'أخرى',
};

/** D9 — highlight a line when |variance| > 2 % of expected or its value > 1,000. */
export const HIGHLIGHT_VARIANCE_PCT = 0.02;
export const HIGHLIGHT_VARIANCE_VALUE = 1000;
