import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { BranchScope } from '../../common/utils/branch-scope.util';
import { businessToday } from '../../common/utils/business-date.util';
import { AttendanceCalcService } from '../attendance/attendance-calc.service';
import { AttendanceDayStatus } from '../attendance/attendance.enum';
import { FinancialCenterLedgerService } from '../financial-center/financial-center-ledger.service';
import {
  Grouping,
  autoGrouping,
  groupKey,
  groupKeys,
} from '../sales-dashboard/sales-dashboard-math';
import { HrDashboardQueryDto } from './dto/hr-dashboard-query.dto';
import {
  ATTENDANCE_MAX_DAYS,
  AttendanceCounts,
  addCounts,
  attendanceRates,
  compareValues,
  daysBetween,
  emptyCounts,
  pct,
  round2,
} from './hr-dashboard-math';
import { EMPLOYED_NOW, employeeWhere, num, str } from './hr-dashboard-sql';

interface AttEmployee {
  id: string;
  code: string | null;
  name: string | null;
  nameEn: string | null;
  departmentId: string | null;
  department: string | null;
  departmentEn: string | null;
  shiftId: string | null;
  hireDate: string | null;
  exitDate: string | null;
}

const S = AttendanceDayStatus;
/** Day statuses that are not counted at all (future days, days before hiring / after leaving). */
const UNCOUNTED = new Set<string>([S.PENDING, S.NOT_EMPLOYED]);

/**
 * Attendance & absence and leaves & requests — read-only.
 *
 * Attendance days are not stored: they are computed on request by the
 * attendance module's own calculator (the same days the attendance screens
 * show), for employees with attendance turned on. An approved leave day is a
 * «leave» day, not a working day, so it is never absence. The window is capped
 * at ATTENDANCE_MAX_DAYS.
 *
 * Leave requests belong to the period of their first day; their «days» are the
 * request's own working days (no proration across the period edge).
 */
@Injectable()
export class HrAttendanceDashboardService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly ledger: FinancialCenterLedgerService,
    private readonly calc: AttendanceCalcService,
  ) {}

  // =========================================================
  // ATTENDANCE
  // =========================================================
  async attendance(q: HrDashboardQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    const days = daysBetween(w.from, w.to) + 1;
    const grouping: Grouping = q.grouping ?? autoGrouping(w.from, w.to);
    if (days > ATTENDANCE_MAX_DAYS)
      return {
        period: { from: w.from, to: w.to },
        limited: true as const,
        maxDays: ATTENDANCE_MAX_DAYS,
      };

    const cmpOk =
      !!w.compare &&
      daysBetween(w.compare.from, w.compare.to) + 1 <= ATTENDANCE_MAX_DAYS;
    const [emps, cmpEmps] = await Promise.all([
      this.employees(q, scope, w.from, w.to),
      cmpOk
        ? this.employees(q, scope, w.compare!.from, w.compare!.to)
        : Promise.resolve(null),
    ]);
    const [cur, prev] = await Promise.all([
      this.calc.computeDays(emps, w.from, w.to),
      cmpEmps
        ? this.calc.computeDays(cmpEmps, w.compare!.from, w.compare!.to)
        : Promise.resolve(null),
    ]);

    const company = emptyCounts();
    const trend = new Map(
      groupKeys(w.from, w.to, grouping).map((k) => [k, emptyCounts()]),
    );
    const statusMix = new Map<string, number>();
    const byDept = new Map<
      string,
      {
        id: string | null;
        name: string | null;
        nameEn: string | null;
        employees: number;
        counts: AttendanceCounts;
      }
    >();
    const employees = emps.map((e) => {
      const list = cur.get(e.id) ?? [];
      const t = this.calc.totals(list);
      addCounts(company, t);
      for (const d of list) {
        if (UNCOUNTED.has(d.status)) continue;
        statusMix.set(d.status, (statusMix.get(d.status) ?? 0) + 1);
        const bucket = trend.get(groupKey(d.date, grouping));
        if (bucket) addCounts(bucket, this.calc.totals([d]));
      }
      const dk = e.departmentId ?? '';
      const dep = byDept.get(dk) ?? {
        id: e.departmentId,
        name: e.department,
        nameEn: e.departmentEn,
        employees: 0,
        counts: emptyCounts(),
      };
      dep.employees++;
      addCounts(dep.counts, t);
      byDept.set(dk, dep);
      return {
        employeeId: e.id,
        code: e.code,
        name: e.name,
        nameEn: e.nameEn,
        department: e.department,
        departmentEn: e.departmentEn,
        ...this.figures(t),
      };
    });

    let previous: AttendanceCounts | null = null;
    if (prev && cmpEmps) {
      previous = emptyCounts();
      for (const e of cmpEmps)
        addCounts(previous, this.calc.totals(prev.get(e.id) ?? []));
    }
    const r = attendanceRates(company);
    // A comparison window with no working days has no rates (not 0%).
    const p =
      previous && previous.workingDays > 0 ? attendanceRates(previous) : null;

    return {
      period: { from: w.from, to: w.to },
      compare: cmpOk ? w.compare : null,
      grouping,
      limited: false as const,
      maxDays: ATTENDANCE_MAX_DAYS,
      employeesCounted: emps.length,
      kpis: {
        attendanceRate: compareValues(
          r.attendanceRate ?? 0,
          p ? (p.attendanceRate ?? 0) : null,
        ),
        absenceRate: compareValues(
          r.absenceRate ?? 0,
          p ? (p.absenceRate ?? 0) : null,
        ),
        lateRate: compareValues(r.lateRate ?? 0, p ? (p.lateRate ?? 0) : null),
        absentDays: compareValues(
          company.absentDays,
          previous?.absentDays ?? null,
        ),
        lateDays: compareValues(company.lateDays, previous?.lateDays ?? null),
        lateHours: compareValues(r.lateHours, p?.lateHours ?? null),
        overtimeHours: compareValues(r.overtimeHours, p?.overtimeHours ?? null),
        earlyLeaveDays: company.earlyLeaveDays,
        incompleteDays: company.incompleteDays,
        leaveDays: company.leaveDays,
        workingDays: company.workingDays,
        presentDays: company.presentDays,
        hasRates: company.workingDays > 0,
      },
      trend: [...trend.entries()].map(([bucket, c]) => ({
        bucket,
        ...this.figures(c),
      })),
      statusMix: [...statusMix.entries()]
        .map(([status, count]) => ({ status, count }))
        .sort((a, b) => b.count - a.count),
      byDepartment: [...byDept.values()].map((d) => ({
        departmentId: d.id,
        name: d.name,
        nameEn: d.nameEn,
        employees: d.employees,
        ...this.figures(d.counts),
      })),
      employees,
    };
  }

  /** Overview: attendance / absence / late rates of the period (null when the period is too long). */
  async summary(q: HrDashboardQueryDto, scope: BranchScope) {
    const a = await this.attendance(q, scope);
    if (a.limited) return { limited: true as const, maxDays: a.maxDays };
    return {
      limited: false as const,
      attendanceRate: a.kpis.attendanceRate,
      absenceRate: a.kpis.absenceRate,
      lateRate: a.kpis.lateRate,
      overtimeHours: a.kpis.overtimeHours,
      hasRates: a.kpis.hasRates,
    };
  }

  /** Employees whose absence over [from, to] is above `rate` % (alerts). */
  async highAbsence(
    q: HrDashboardQueryDto,
    scope: BranchScope,
    from: string,
    to: string,
    rate: number,
  ) {
    const emps = await this.employees(q, scope, from, to);
    const days = await this.calc.computeDays(emps, from, to);
    return emps
      .map((e) => ({ e, t: this.calc.totals(days.get(e.id) ?? []) }))
      .map(({ e, t }) => ({
        employeeId: e.id,
        code: e.code,
        name: e.name,
        nameEn: e.nameEn,
        department: e.department,
        departmentEn: e.departmentEn,
        absentDays: t.absentDays,
        workingDays: t.workingDays,
        absenceRate: pct(t.absentDays, t.workingDays),
      }))
      .filter((r) => r.absenceRate != null && r.absenceRate > rate)
      .sort((a, b) => (b.absenceRate ?? 0) - (a.absenceRate ?? 0));
  }

  private figures(c: AttendanceCounts) {
    return {
      workingDays: c.workingDays,
      presentDays: c.presentDays,
      absentDays: c.absentDays,
      incompleteDays: c.incompleteDays,
      lateDays: c.lateDays,
      earlyLeaveDays: c.earlyLeaveDays,
      leaveDays: c.leaveDays,
      ...attendanceRates(c),
    };
  }

  /** Attendance-enabled employees on the payroll at some point of [from, to]. */
  private async employees(
    q: HrDashboardQueryDto,
    scope: BranchScope,
    from: string,
    to: string,
  ): Promise<AttEmployee[]> {
    const f = employeeWhere(q, scope);
    const rows: Record<string, unknown>[] = await this.dataSource.query<
      Record<string, unknown>[]
    >(
      `SELECT e.id, e.code, e.name, e.name_en nameEn, e.department_id departmentId, d.name department, d.name_en departmentEn,
              e.shift_id shiftId, DATE_FORMAT(e.hire_date, '%Y-%m-%d') hireDate, DATE_FORMAT(e.exit_date, '%Y-%m-%d') exitDate
         FROM employees e
         LEFT JOIN departments d ON d.id = e.department_id
        WHERE ${f.sql} AND e.attendance_enabled = 1
          AND (e.hire_date IS NULL OR e.hire_date <= ?)
          AND (e.exit_date >= ? OR (e.exit_date IS NULL AND ${EMPLOYED_NOW}))
        ORDER BY e.name`,
      [...f.params, to, from],
    );
    return rows.map((r) => ({
      id: String(r.id),
      code: str(r.code),
      name: str(r.name),
      nameEn: str(r.nameEn),
      departmentId: str(r.departmentId),
      department: str(r.department),
      departmentEn: str(r.departmentEn),
      shiftId: str(r.shiftId),
      hireDate: str(r.hireDate),
      exitDate: str(r.exitDate),
    }));
  }

  // =========================================================
  // LEAVES & REQUESTS
  // =========================================================
  async leaves(
    q: HrDashboardQueryDto,
    scope: BranchScope,
    opts: { requests: boolean; permissions: boolean },
  ) {
    const w = this.ledger.window(q);
    const grouping: Grouping = q.grouping ?? autoGrouping(w.from, w.to);
    const today = businessToday();
    const f = employeeWhere(q, scope);

    const [rows, cmpRows, pending, onLeave] = await Promise.all([
      this.leaveRows(f, w.from, w.to),
      w.compare
        ? this.leaveRows(f, w.compare.from, w.compare.to)
        : Promise.resolve(null),
      this.dataSource.query<Record<string, unknown>[]>(
        `SELECT l.id, l.employee_id employeeId, e.code, e.name, e.name_en nameEn, d.name department, d.name_en departmentEn,
                l.leave_type_name type, DATE_FORMAT(l.from_date, '%Y-%m-%d') fromDate, DATE_FORMAT(l.to_date, '%Y-%m-%d') toDate,
                l.days, DATE_FORMAT(l.created_at, '%Y-%m-%d') requested
           FROM leave_requests l JOIN employees e ON e.id = l.employee_id LEFT JOIN departments d ON d.id = e.department_id
          WHERE l.deleted_at IS NULL AND l.status = 'pending' AND ${f.sql}
          ORDER BY l.created_at`,
        f.params,
      ),
      // Decision 1: «on leave now» = the employee's status is «في إجازة»; the
      // approved leave covering today (if any) only adds its type and end date.
      this.dataSource.query<Record<string, unknown>[]>(
        `SELECT e.id employeeId, e.code, e.name, e.name_en nameEn, d.name department, d.name_en departmentEn,
                (SELECT l.leave_type_name FROM leave_requests l WHERE l.employee_id = e.id AND l.deleted_at IS NULL AND l.status = 'approved'
                    AND l.from_date <= ? AND l.to_date >= ? ORDER BY l.from_date DESC LIMIT 1) type,
                (SELECT DATE_FORMAT(l.to_date, '%Y-%m-%d') FROM leave_requests l WHERE l.employee_id = e.id AND l.deleted_at IS NULL AND l.status = 'approved'
                    AND l.from_date <= ? AND l.to_date >= ? ORDER BY l.from_date DESC LIMIT 1) untilDate
           FROM employees e LEFT JOIN departments d ON d.id = e.department_id
          WHERE e.employment_status = 'on_leave' AND ${f.sql}
          ORDER BY e.name`,
        [today, today, today, today, ...f.params],
      ),
    ]);

    const approved = rows.filter((r) => r.status === 'approved');
    const approvedDays = round2(approved.reduce((s, r) => s + r.days, 0));
    const cmpApprovedDays = cmpRows
      ? round2(
          cmpRows
            .filter((r) => r.status === 'approved')
            .reduce((s, r) => s + r.days, 0),
        )
      : null;
    const decided = rows.filter(
      (r) => (r.status === 'approved' || r.status === 'rejected') && r.decided,
    );
    const rejected = rows.filter((r) => r.status === 'rejected').length;

    const byType = new Map<
      string,
      {
        type: string;
        requests: number;
        approvedDays: number;
        approved: number;
        pending: number;
        rejected: number;
      }
    >();
    const byStatus = new Map<string, number>();
    const trend = new Map(
      groupKeys(w.from, w.to, grouping).map((k) => [
        k,
        { approvedDays: 0, requests: 0 },
      ]),
    );
    const byDept = new Map<
      string,
      {
        name: string | null;
        nameEn: string | null;
        requests: number;
        approvedDays: number;
        employees: Set<string>;
      }
    >();
    const byEmp = new Map<
      string,
      {
        employeeId: string;
        code: string | null;
        name: string | null;
        nameEn: string | null;
        department: string | null;
        departmentEn: string | null;
        requests: number;
        approvedDays: number;
      }
    >();
    for (const r of rows) {
      const t = byType.get(r.type) ?? {
        type: r.type,
        requests: 0,
        approvedDays: 0,
        approved: 0,
        pending: 0,
        rejected: 0,
      };
      t.requests++;
      if (r.status === 'approved') {
        t.approved++;
        t.approvedDays += r.days;
      }
      if (r.status === 'pending') t.pending++;
      if (r.status === 'rejected') t.rejected++;
      byType.set(r.type, t);
      byStatus.set(r.status, (byStatus.get(r.status) ?? 0) + 1);
      const b = trend.get(groupKey(r.fromDate, grouping));
      if (b) {
        b.requests++;
        if (r.status === 'approved') b.approvedDays += r.days;
      }
      const dk = r.departmentId ?? '';
      const dep = byDept.get(dk) ?? {
        name: r.department,
        nameEn: r.departmentEn,
        requests: 0,
        approvedDays: 0,
        employees: new Set<string>(),
      };
      dep.requests++;
      if (r.status === 'approved') {
        dep.approvedDays += r.days;
        dep.employees.add(r.employeeId);
      }
      byDept.set(dk, dep);
      const em = byEmp.get(r.employeeId) ?? {
        employeeId: r.employeeId,
        code: r.code,
        name: r.name,
        nameEn: r.nameEn,
        department: r.department,
        departmentEn: r.departmentEn,
        requests: 0,
        approvedDays: 0,
      };
      em.requests++;
      if (r.status === 'approved') em.approvedDays += r.days;
      byEmp.set(r.employeeId, em);
    }

    const [requests, permissions] = await Promise.all([
      opts.requests
        ? this.hrRequests(f, w.from, w.to, today)
        : Promise.resolve(null),
      opts.permissions
        ? this.workPermissions(f, w.from, w.to)
        : Promise.resolve(null),
    ]);

    return {
      period: { from: w.from, to: w.to },
      compare: w.compare,
      grouping,
      kpis: {
        requests: compareValues(rows.length, cmpRows ? cmpRows.length : null),
        approvedDays: compareValues(approvedDays, cmpApprovedDays),
        pending: pending.length,
        onLeaveNow: onLeave.length,
        rejectionRate: pct(rejected, decided.length),
        averageDecisionDays: decided.length
          ? round2(
              decided.reduce(
                (s, r) => s + Math.max(0, daysBetween(r.requested, r.decided!)),
                0,
              ) / decided.length,
            )
          : null,
      },
      byType: [...byType.values()]
        .map((t) => ({ ...t, approvedDays: round2(t.approvedDays) }))
        .sort((a, b) => b.approvedDays - a.approvedDays),
      byStatus: [...byStatus.entries()].map(([status, count]) => ({
        status,
        count,
      })),
      trend: [...trend.entries()].map(([bucket, v]) => ({
        bucket,
        approvedDays: round2(v.approvedDays),
        requests: v.requests,
      })),
      byDepartment: [...byDept.values()]
        .map((d) => ({
          name: d.name,
          nameEn: d.nameEn,
          requests: d.requests,
          approvedDays: round2(d.approvedDays),
          employees: d.employees.size,
        }))
        .sort((a, b) => b.approvedDays - a.approvedDays),
      employees: [...byEmp.values()]
        .map((e) => ({ ...e, approvedDays: round2(e.approvedDays) }))
        .sort((a, b) => b.approvedDays - a.approvedDays),
      pending: pending.map((r) => ({
        id: String(r.id),
        employeeId: String(r.employeeId),
        code: str(r.code),
        name: str(r.name),
        nameEn: str(r.nameEn),
        department: str(r.department),
        departmentEn: str(r.departmentEn),
        type: str(r.type),
        fromDate: str(r.fromDate),
        toDate: str(r.toDate),
        days: num(r.days),
        requested: str(r.requested),
        waitingDays: r.requested
          ? Math.max(0, daysBetween(str(r.requested) ?? today, today))
          : null,
      })),
      onLeave: onLeave.map((r) => ({
        employeeId: String(r.employeeId),
        code: str(r.code),
        name: str(r.name),
        nameEn: str(r.nameEn),
        department: str(r.department),
        departmentEn: str(r.departmentEn),
        type: str(r.type),
        untilDate: str(r.untilDate),
      })),
      requests,
      permissions,
    };
  }

  /** Leave requests whose first day falls in [from, to]. */
  private async leaveRows(
    f: { sql: string; params: unknown[] },
    from: string,
    to: string,
  ) {
    const rows: Record<string, unknown>[] = await this.dataSource.query<
      Record<string, unknown>[]
    >(
      `SELECT l.employee_id employeeId, e.code, e.name, e.name_en nameEn, e.department_id departmentId, d.name department, d.name_en departmentEn,
              l.leave_type_name type, l.status, l.days, DATE_FORMAT(l.from_date, '%Y-%m-%d') fromDate,
              DATE_FORMAT(l.created_at, '%Y-%m-%d') requested, DATE_FORMAT(l.decided_at, '%Y-%m-%d') decided
         FROM leave_requests l JOIN employees e ON e.id = l.employee_id LEFT JOIN departments d ON d.id = e.department_id
        WHERE l.deleted_at IS NULL AND l.from_date BETWEEN ? AND ? AND ${f.sql}`,
      [from, to, ...f.params],
    );
    return rows.map((r) => ({
      employeeId: String(r.employeeId),
      code: str(r.code),
      name: str(r.name),
      nameEn: str(r.nameEn),
      departmentId: str(r.departmentId),
      department: str(r.department),
      departmentEn: str(r.departmentEn),
      type: str(r.type) ?? '',
      status: String(r.status),
      days: num(r.days),
      fromDate: String(r.fromDate),
      requested: String(r.requested),
      decided: str(r.decided),
    }));
  }

  /** HR requests raised in the period, plus the ones still open now (any date). */
  private async hrRequests(
    f: { sql: string; params: unknown[] },
    from: string,
    to: string,
    today: string,
  ) {
    const [period, open]: Record<string, unknown>[][] = await Promise.all([
      this.dataSource.query<Record<string, unknown>[]>(
        `SELECT h.request_type type, h.status, DATE_FORMAT(h.created_at, '%Y-%m-%d') created, DATE_FORMAT(h.handled_at, '%Y-%m-%d') handled
           FROM hr_requests h JOIN employees e ON e.id = h.employee_id
          WHERE h.deleted_at IS NULL AND h.created_at >= ? AND h.created_at < DATE_ADD(?, INTERVAL 1 DAY) AND ${f.sql}`,
        [from, to, ...f.params],
      ),
      this.dataSource.query<Record<string, unknown>[]>(
        `SELECT h.id, h.employee_id employeeId, e.code, e.name, e.name_en nameEn, h.request_type type, h.subject, h.status,
                DATE_FORMAT(h.created_at, '%Y-%m-%d') created
           FROM hr_requests h JOIN employees e ON e.id = h.employee_id
          WHERE h.deleted_at IS NULL AND h.status IN ('new','in_progress') AND ${f.sql}
          ORDER BY h.created_at`,
        f.params,
      ),
    ]);
    const byType = new Map<string, number>();
    const byStatus = new Map<string, number>();
    const handled = period.filter(
      (r) => r.handled && (r.status === 'done' || r.status === 'rejected'),
    );
    for (const r of period) {
      byType.set(String(r.type), (byType.get(String(r.type)) ?? 0) + 1);
      byStatus.set(String(r.status), (byStatus.get(String(r.status)) ?? 0) + 1);
    }
    return {
      total: period.length,
      open: open.length,
      averageHandlingDays: handled.length
        ? round2(
            handled.reduce(
              (s, r) =>
                s +
                Math.max(0, daysBetween(String(r.created), String(r.handled))),
              0,
            ) / handled.length,
          )
        : null,
      byType: [...byType.entries()]
        .map(([type, count]) => ({ type, count }))
        .sort((a, b) => b.count - a.count),
      byStatus: [...byStatus.entries()].map(([status, count]) => ({
        status,
        count,
      })),
      openList: open.map((r) => ({
        id: String(r.id),
        employeeId: String(r.employeeId),
        code: str(r.code),
        name: str(r.name),
        nameEn: str(r.nameEn),
        type: String(r.type),
        subject: str(r.subject),
        status: String(r.status),
        created: str(r.created),
        waitingDays: r.created
          ? Math.max(0, daysBetween(str(r.created) ?? today, today))
          : null,
      })),
    };
  }

  /** Work permissions (missions / personal) dated in the period. */
  private async workPermissions(
    f: { sql: string; params: unknown[] },
    from: string,
    to: string,
  ) {
    const rows: Record<string, unknown>[] = await this.dataSource.query<
      Record<string, unknown>[]
    >(
      `SELECT x.permission_type type, x.status, COUNT(*) n, SUM(CASE WHEN x.full_day = 1 THEN 1 ELSE 0 END) fullDays, COALESCE(SUM(x.minutes), 0) minutes
         FROM attendance_permissions x JOIN employees e ON e.id = x.employee_id
        WHERE x.deleted_at IS NULL AND x.permission_date BETWEEN ? AND ? AND ${f.sql}
        GROUP BY x.permission_type, x.status`,
      [from, to, ...f.params],
    );
    const types = new Map<
      string,
      {
        type: string;
        approved: number;
        pending: number;
        rejected: number;
        fullDays: number;
        hours: number;
      }
    >();
    for (const r of rows) {
      const t = types.get(String(r.type)) ?? {
        type: String(r.type),
        approved: 0,
        pending: 0,
        rejected: 0,
        fullDays: 0,
        hours: 0,
      };
      const status = String(r.status);
      if (status === 'approved') {
        t.approved += num(r.n);
        t.fullDays += num(r.fullDays);
        t.hours = round2(t.hours + num(r.minutes) / 60);
      } else if (status === 'pending') t.pending += num(r.n);
      else if (status === 'rejected') t.rejected += num(r.n);
      types.set(t.type, t);
    }
    return { byType: [...types.values()] };
  }
}
