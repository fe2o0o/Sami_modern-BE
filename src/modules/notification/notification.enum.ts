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
}
