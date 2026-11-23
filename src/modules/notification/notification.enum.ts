/** Visual weight of a notification (drives the icon/colour in the bell). */
export enum NotificationSeverity {
  INFO = 'info',
  SUCCESS = 'success',
  WARNING = 'warning',
  DANGER = 'danger',
}

/**
 * Every notification kind the system emits. Stable string — stored on the row,
 * used by the FE for the icon and (later) by per-type user preferences.
 * Convention: `<area>.<event>`.
 */
export enum NotificationType {
  /** Free-form / manual notification (also used by the test endpoint). */
  SYSTEM = 'system.message',
  LEAVE_REQUEST_CREATED = 'leave_request.created',
  HR_REQUEST_CREATED = 'hr_request.created',
}
