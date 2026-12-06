import {
  daysBetween,
  pct,
  round2,
  shiftIso,
} from '../financial-center/financial-center-math';
import { compareValues } from '../purchase-dashboard/purchase-dashboard-math';

export { compareValues, daysBetween, pct, round2, shiftIso };

/** Longest attendance window computed on request (attendance days are not stored). */
export const ATTENDANCE_MAX_DAYS = 93;
/** Alerts: contracts / documents ending within this many days. */
export const EXPIRY_ALERT_DAYS = 30;
/** Alerts: a leave or HR request waiting longer than this many days. */
export const PENDING_ALERT_DAYS = 3;
/** Alerts: an employee whose absence over the last 30 days is above this rate (%). */
export const ABSENCE_ALERT_RATE = 10;
/** Alerts: the window the absence rate is measured over. */
export const ABSENCE_ALERT_WINDOW = 30;

export const AGE_BANDS = [
  'lt25',
  'a25_34',
  'a35_44',
  'a45_54',
  'a55_plus',
  'unknown',
] as const;
export type AgeBand = (typeof AGE_BANDS)[number];

export const TENURE_BANDS = [
  'lt1',
  't1_3',
  't3_5',
  't5_10',
  't10_plus',
  'unknown',
] as const;
export type TenureBand = (typeof TENURE_BANDS)[number];

/** Whole years from `fromIso` to `toIso` (birthday / anniversary already reached). */
export function wholeYears(fromIso: string, toIso: string): number {
  const [fy, fm, fd] = fromIso.slice(0, 10).split('-').map(Number);
  const [ty, tm, td] = toIso.slice(0, 10).split('-').map(Number);
  let y = ty - fy;
  if (tm < fm || (tm === fm && td < fd)) y--;
  return y;
}

/** Fractional years of service (one decimal) between hire and `toIso`; null without a hire date. */
export function tenureYears(
  hireDate: string | null,
  toIso: string,
): number | null {
  if (!hireDate) return null;
  const d = daysBetween(hireDate.slice(0, 10), toIso);
  return d < 0 ? 0 : Math.round((d / 365.25) * 10) / 10;
}

export function ageBand(birthDate: string | null, today: string): AgeBand {
  if (!birthDate) return 'unknown';
  const age = wholeYears(birthDate, today);
  if (age < 25) return 'lt25';
  if (age < 35) return 'a25_34';
  if (age < 45) return 'a35_44';
  if (age < 55) return 'a45_54';
  return 'a55_plus';
}

export function tenureBand(hireDate: string | null, today: string): TenureBand {
  const t = tenureYears(hireDate, today);
  if (t == null) return 'unknown';
  if (t < 1) return 'lt1';
  if (t < 3) return 't1_3';
  if (t < 5) return 't3_5';
  if (t < 10) return 't5_10';
  return 't10_plus';
}

/**
 * Was the employee on the payroll on `day`? Hired on or before it (an unknown
 * hire date counts as employed) and not yet left: an exit date after the day,
 * or no exit date while still active / on leave. A resigned / terminated
 * employee without an exit date is never counted — the day they left is unknown.
 */
export function employedOn(
  e: {
    hireDate: string | null;
    exitDate: string | null;
    status: string | null;
  },
  day: string,
): boolean {
  if (e.hireDate && e.hireDate.slice(0, 10) > day) return false;
  if (e.exitDate) return e.exitDate.slice(0, 10) > day;
  return e.status === 'active' || e.status === 'on_leave';
}

/** Turnover % = exits ÷ average headcount (period start and end). */
export function turnoverRate(
  exits: number,
  startHeadcount: number,
  endHeadcount: number,
): number | null {
  const avg = (startHeadcount + endHeadcount) / 2;
  return avg > 0 ? round2((exits / avg) * 100) : null;
}

/** Attendance figures of a set of days (counts from `AttendanceCalcService.totals`). */
export interface AttendanceCounts {
  workingDays: number;
  presentDays: number;
  absentDays: number;
  incompleteDays: number;
  lateDays: number;
  lateMinutes: number;
  earlyLeaveDays: number;
  earlyLeaveMinutes: number;
  overtimeMinutes: number;
  workedMinutes: number;
  leaveDays: number;
}

export function emptyCounts(): AttendanceCounts {
  return {
    workingDays: 0,
    presentDays: 0,
    absentDays: 0,
    incompleteDays: 0,
    lateDays: 0,
    lateMinutes: 0,
    earlyLeaveDays: 0,
    earlyLeaveMinutes: 0,
    overtimeMinutes: 0,
    workedMinutes: 0,
    leaveDays: 0,
  };
}

export function addCounts(
  a: AttendanceCounts,
  b: Partial<AttendanceCounts>,
): AttendanceCounts {
  for (const k of Object.keys(a) as (keyof AttendanceCounts)[])
    a[k] += b[k] ?? 0;
  return a;
}

/**
 * Rates over working days (weekly days off, holidays and approved leave are
 * not working days, so approved leave is never absence). Late rate is over the
 * days the employee actually came in.
 */
export function attendanceRates(c: AttendanceCounts) {
  return {
    attendanceRate: pct(c.presentDays, c.workingDays),
    absenceRate: pct(c.absentDays, c.workingDays),
    lateRate: pct(c.lateDays, c.presentDays),
    lateHours: round2(c.lateMinutes / 60),
    earlyLeaveHours: round2(c.earlyLeaveMinutes / 60),
    overtimeHours: round2(c.overtimeMinutes / 60),
    workedHours: round2(c.workedMinutes / 60),
  };
}

/** Gross pay of a payroll line — everything earned before deductions and advance recovery. */
export function grossPay(l: {
  earnings: number;
  commissions: number;
  lateCommissions: number;
  manufacturingWages: number;
  bonuses: number;
}): number {
  return round2(
    l.earnings +
      l.commissions +
      l.lateCommissions +
      l.manufacturingWages +
      l.bonuses,
  );
}

/** First day of the month of `iso`. */
export const monthStart = (iso: string): string => `${iso.slice(0, 7)}-01`;
