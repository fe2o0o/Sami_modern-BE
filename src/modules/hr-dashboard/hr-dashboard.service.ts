import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { BranchScope } from '../../common/utils/branch-scope.util';
import { businessToday } from '../../common/utils/business-date.util';
import { AttendanceCalcService } from '../attendance/attendance-calc.service';
import { FinancialCenterLedgerService } from '../financial-center/financial-center-ledger.service';
import {
  Grouping,
  autoGrouping,
  groupKeys,
} from '../sales-dashboard/sales-dashboard-math';
import { HrDashboardQueryDto } from './dto/hr-dashboard-query.dto';
import { HrAttendanceDashboardService } from './hr-attendance-dashboard.service';
import { HrPayrollDashboardService } from './hr-payroll-dashboard.service';
import {
  ABSENCE_ALERT_RATE,
  ABSENCE_ALERT_WINDOW,
  AGE_BANDS,
  EXPIRY_ALERT_DAYS,
  PENDING_ALERT_DAYS,
  TENURE_BANDS,
  ageBand,
  compareValues,
  daysBetween,
  employedOn,
  round2,
  shiftIso,
  tenureBand,
  tenureYears,
  turnoverRate,
} from './hr-dashboard-math';
import { employeeWhere, num, str } from './hr-dashboard-sql';

export interface HrEmployee {
  id: string;
  code: string | null;
  name: string | null;
  nameEn: string | null;
  jobTitle: string | null;
  departmentId: string | null;
  department: string | null;
  departmentEn: string | null;
  grade: string | null;
  gradeEn: string | null;
  contractType: string | null;
  status: string | null;
  gender: string | null;
  birthDate: string | null;
  hireDate: string | null;
  exitDate: string | null;
  exitReason: string | null;
  contractEnd: string | null;
}

/** What the caller may see in the sections that mix several areas. */
export interface HrAccess {
  hr: boolean;
  attendance: boolean;
  leaves: boolean;
  requests: boolean;
  documents: boolean;
  payroll: boolean;
}

const isEmployedNow = (e: HrEmployee) =>
  e.status === 'active' || e.status === 'on_leave';
const inRange = (d: string | null, from: string, to: string) =>
  !!d && d >= from && d <= to;

/** Start date of a trend bucket key (day / week start, or 'YYYY-MM'). */
const bucketStart = (k: string) => (k.length === 7 ? `${k}-01` : k);

/**
 * HR dashboard — read-only workforce figures (overview, departments &
 * workforce, lifecycle, alerts). Headcount on a date follows hire / exit
 * dates (`employedOn`); "now" follows the current employment status. The
 * filters (branch, department, status, contract type) select the employees;
 * branch access is the attendance / leave screens' rule.
 */
@Injectable()
export class HrDashboardService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly ledger: FinancialCenterLedgerService,
    private readonly attendanceDash: HrAttendanceDashboardService,
    private readonly payrollDash: HrPayrollDashboardService,
    private readonly calc: AttendanceCalcService,
  ) {}

  // =========================================================
  // OVERVIEW
  // =========================================================
  async overview(
    q: HrDashboardQueryDto,
    scope: BranchScope,
    access: { attendance: boolean; payroll: boolean },
  ) {
    const w = this.ledger.window(q);
    const grouping: Grouping = q.grouping ?? autoGrouping(w.from, w.to);
    const today = businessToday();
    const [emps, attendance, payroll] = await Promise.all([
      this.employees(q, scope),
      access.attendance
        ? this.attendanceDash.summary(q, scope)
        : Promise.resolve(null),
      access.payroll
        ? this.payrollDash.summary(q, scope)
        : Promise.resolve(null),
    ]);

    const flow = (from: string, to: string) => {
      const start = emps.filter((e) =>
        employedOn(e, shiftIso(from, -1)),
      ).length;
      const end = emps.filter((e) => employedOn(e, to)).length;
      const hires = emps.filter((e) => inRange(e.hireDate, from, to)).length;
      const exits = emps.filter((e) => inRange(e.exitDate, from, to)).length;
      return {
        start,
        end,
        hires,
        exits,
        turnover: turnoverRate(exits, start, end),
      };
    };
    const cur = flow(w.from, w.to);
    const prev = w.compare ? flow(w.compare.from, w.compare.to) : null;

    const now = emps.filter(isEmployedNow);
    const tenures = now
      .map((e) => tenureYears(e.hireDate, today))
      .filter((t): t is number => t != null);
    const soon = shiftIso(today, EXPIRY_ALERT_DAYS);

    const keys = groupKeys(w.from, w.to, grouping);
    const trend = keys.map((k, i) => {
      const start = i === 0 ? w.from : bucketStart(k);
      const end =
        i < keys.length - 1 ? shiftIso(bucketStart(keys[i + 1]), -1) : w.to;
      const to = end > w.to ? w.to : end;
      return {
        bucket: k,
        headcount: emps.filter((e) => employedOn(e, to)).length,
        hires: emps.filter((e) => inRange(e.hireDate, start, to)).length,
        exits: emps.filter((e) => inRange(e.exitDate, start, to)).length,
      };
    });

    return {
      period: { from: w.from, to: w.to },
      compare: w.compare,
      grouping,
      today,
      kpis: {
        headcount: now.length,
        active: now.filter((e) => e.status === 'active').length,
        onLeave: now.filter((e) => e.status === 'on_leave').length,
        periodEndHeadcount: compareValues(cur.end, prev?.end ?? null),
        hires: compareValues(cur.hires, prev?.hires ?? null),
        exits: compareValues(cur.exits, prev?.exits ?? null),
        netChange: cur.hires - cur.exits,
        turnover: compareValues(
          cur.turnover ?? 0,
          prev ? (prev.turnover ?? 0) : null,
        ),
        hasTurnover: cur.turnover != null,
        averageTenure: tenures.length
          ? round2(tenures.reduce((a, b) => a + b, 0) / tenures.length)
          : null,
        contractsEnding: now.filter(
          (e) =>
            e.contractEnd && e.contractEnd >= today && e.contractEnd <= soon,
        ).length,
        noDepartment: now.filter((e) => !e.departmentId).length,
      },
      trend,
      byStatus: this.countBy(emps, (e) => e.status ?? 'unknown'),
      byDepartment: this.departmentCounts(now),
      byContract: this.countBy(now, (e) => e.contractType ?? 'unknown'),
      attendance,
      payroll,
    };
  }

  // =========================================================
  // DEPARTMENTS & WORKFORCE
  // =========================================================
  async workforce(q: HrDashboardQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    const today = businessToday();
    const [emps, branches, departments] = await Promise.all([
      this.employees(q, scope),
      this.branchLinks(),
      this.departments(),
    ]);
    const now = emps.filter(isEmployedNow);

    const depts = new Map<
      string,
      {
        departmentId: string | null;
        name: string | null;
        nameEn: string | null;
        manager: string | null;
        active: boolean;
        headcount: number;
        onLeave: number;
        hires: number;
        exits: number;
        tenure: number[];
        start: number;
        end: number;
      }
    >();
    const dep = (
      id: string | null,
      name: string | null,
      nameEn: string | null,
    ) => {
      const k = id ?? '';
      let d = depts.get(k);
      if (!d) {
        const meta = id ? departments.get(id) : undefined;
        d = {
          departmentId: id,
          name: meta?.name ?? name,
          nameEn: meta?.nameEn ?? nameEn,
          manager: meta?.manager ?? null,
          active: meta?.active ?? true,
          headcount: 0,
          onLeave: 0,
          hires: 0,
          exits: 0,
          tenure: [],
          start: 0,
          end: 0,
        };
        depts.set(k, d);
      }
      return d;
    };
    for (const e of emps) {
      const d = dep(e.departmentId, e.department, e.departmentEn);
      if (isEmployedNow(e)) {
        d.headcount++;
        if (e.status === 'on_leave') d.onLeave++;
        const t = tenureYears(e.hireDate, today);
        if (t != null) d.tenure.push(t);
      }
      if (inRange(e.hireDate, w.from, w.to)) d.hires++;
      if (inRange(e.exitDate, w.from, w.to)) d.exits++;
      if (employedOn(e, shiftIso(w.from, -1))) d.start++;
      if (employedOn(e, w.to)) d.end++;
    }

    // An employee linked to several branches appears under each of them.
    const byBranch = new Map<
      string,
      { branchId: string | null; name: string | null; headcount: number }
    >();
    for (const e of now) {
      const links = branches.get(e.id) ?? [{ id: null, name: null }];
      for (const b of links) {
        const k = b.id ?? '';
        const row = byBranch.get(k) ?? {
          branchId: b.id,
          name: b.name,
          headcount: 0,
        };
        row.headcount++;
        byBranch.set(k, row);
      }
    }

    return {
      period: { from: w.from, to: w.to },
      today,
      headcount: now.length,
      departments: [...depts.values()]
        .filter((d) => d.headcount || d.hires || d.exits)
        .map((d) => ({
          departmentId: d.departmentId,
          name: d.name,
          nameEn: d.nameEn,
          manager: d.manager,
          active: d.active,
          headcount: d.headcount,
          onLeave: d.onLeave,
          share: now.length ? round2((d.headcount / now.length) * 100) : null,
          hires: d.hires,
          exits: d.exits,
          turnover: turnoverRate(d.exits, d.start, d.end),
          averageTenure: d.tenure.length
            ? round2(d.tenure.reduce((a, b) => a + b, 0) / d.tenure.length)
            : null,
        }))
        .sort((a, b) => b.headcount - a.headcount),
      byContract: this.countBy(now, (e) => e.contractType ?? 'unknown'),
      byGender: this.countBy(now, (e) => e.gender ?? 'unknown'),
      byAge: AGE_BANDS.map((band) => ({
        key: band,
        count: now.filter((e) => ageBand(e.birthDate, today) === band).length,
      })),
      byTenure: TENURE_BANDS.map((band) => ({
        key: band,
        count: now.filter((e) => tenureBand(e.hireDate, today) === band).length,
      })),
      byGrade: this.countBy(
        now,
        (e) => e.grade ?? '',
        (e) => e.gradeEn,
      ),
      byBranch: [...byBranch.values()].sort(
        (a, b) => b.headcount - a.headcount,
      ),
      dataGaps: {
        noDepartment: now.filter((e) => !e.departmentId).length,
        noHireDate: now.filter((e) => !e.hireDate).length,
        noBirthDate: now.filter((e) => !e.birthDate).length,
        noGender: now.filter((e) => !e.gender).length,
        noContractType: now.filter((e) => !e.contractType).length,
      },
    };
  }

  // =========================================================
  // EMPLOYEE LIFECYCLE
  // =========================================================
  async lifecycle(q: HrDashboardQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    const grouping: Grouping = q.grouping ?? autoGrouping(w.from, w.to);
    const today = businessToday();
    const f = employeeWhere(q, scope);
    const [emps, changes] = await Promise.all([
      this.employees(q, scope),
      this.dataSource.query<Record<string, unknown>[]>(
        `SELECT c.from_status fromStatus, c.to_status toStatus, COUNT(*) n
           FROM employee_status_changes c JOIN employees e ON e.id = c.employee_id
          WHERE c.deleted_at IS NULL AND c.effective_date BETWEEN ? AND ? AND ${f.sql}
          GROUP BY c.from_status, c.to_status`,
        [w.from, w.to, ...f.params],
      ),
    ]);

    const start = emps.filter((e) =>
      employedOn(e, shiftIso(w.from, -1)),
    ).length;
    const end = emps.filter((e) => employedOn(e, w.to)).length;
    const hires = emps.filter((e) => inRange(e.hireDate, w.from, w.to));
    const exits = emps.filter((e) => inRange(e.exitDate, w.from, w.to));
    const exitTenure = exits
      .map((e) =>
        e.hireDate && e.exitDate ? tenureYears(e.hireDate, e.exitDate) : null,
      )
      .filter((t): t is number => t != null);
    // Leavers in their first year (early attrition).
    const earlyExits = exits.filter(
      (e) =>
        e.hireDate && e.exitDate && daysBetween(e.hireDate, e.exitDate) < 365,
    ).length;

    let cmp: { hires: number; exits: number; turnover: number } | null = null;
    if (w.compare) {
      const c = w.compare;
      const cs = emps.filter((e) => employedOn(e, shiftIso(c.from, -1))).length;
      const ce = emps.filter((e) => employedOn(e, c.to)).length;
      const cx = emps.filter((e) => inRange(e.exitDate, c.from, c.to)).length;
      cmp = {
        hires: emps.filter((e) => inRange(e.hireDate, c.from, c.to)).length,
        exits: cx,
        turnover: turnoverRate(cx, cs, ce) ?? 0,
      };
    }

    const keys = groupKeys(w.from, w.to, grouping);
    const trend = keys.map((k, i) => {
      const s = i === 0 ? w.from : bucketStart(k);
      const e0 =
        i < keys.length - 1 ? shiftIso(bucketStart(keys[i + 1]), -1) : w.to;
      const e1 = e0 > w.to ? w.to : e0;
      return {
        bucket: k,
        hires: hires.filter((e) => inRange(e.hireDate, s, e1)).length,
        exits: exits.filter((e) => inRange(e.exitDate, s, e1)).length,
      };
    });

    const person = (e: HrEmployee) => ({
      employeeId: e.id,
      code: e.code,
      name: e.name,
      nameEn: e.nameEn,
      jobTitle: e.jobTitle,
      department: e.department,
      departmentEn: e.departmentEn,
      contractType: e.contractType,
      status: e.status,
    });
    const horizon = shiftIso(today, 60);
    return {
      period: { from: w.from, to: w.to },
      compare: w.compare,
      grouping,
      today,
      kpis: {
        hires: compareValues(hires.length, cmp?.hires ?? null),
        exits: compareValues(exits.length, cmp?.exits ?? null),
        netChange: hires.length - exits.length,
        turnover: compareValues(
          turnoverRate(exits.length, start, end) ?? 0,
          cmp?.turnover ?? null,
        ),
        hasTurnover: turnoverRate(exits.length, start, end) != null,
        startHeadcount: start,
        endHeadcount: end,
        averageTenureAtExit: exitTenure.length
          ? round2(exitTenure.reduce((a, b) => a + b, 0) / exitTenure.length)
          : null,
        earlyExits,
      },
      trend,
      exitsByType: this.countBy(exits, (e) => e.status ?? 'unknown'),
      statusChanges: changes.map((r) => ({
        fromStatus: str(r.fromStatus),
        toStatus: String(r.toStatus),
        count: num(r.n),
      })),
      hires: hires
        .map((e) => ({ ...person(e), date: e.hireDate }))
        .sort((a, b) => String(b.date).localeCompare(String(a.date))),
      exits: exits
        .map((e) => ({
          ...person(e),
          date: e.exitDate,
          reason: e.exitReason,
          tenure:
            e.hireDate && e.exitDate
              ? tenureYears(e.hireDate, e.exitDate)
              : null,
        }))
        .sort((a, b) => String(b.date).localeCompare(String(a.date))),
      contractsEnding: emps
        .filter(
          (e) => isEmployedNow(e) && e.contractEnd && e.contractEnd <= horizon,
        )
        .map((e) => ({
          ...person(e),
          contractEnd: e.contractEnd,
          daysLeft: daysBetween(today, e.contractEnd!),
        }))
        .sort((a, b) => a.daysLeft - b.daysLeft),
    };
  }

  // =========================================================
  // HR ALERTS — each kind only for a caller who may see its source
  // =========================================================
  async alerts(q: HrDashboardQueryDto, scope: BranchScope, access: HrAccess) {
    const today = businessToday();
    const soon = shiftIso(today, EXPIRY_ALERT_DAYS);
    const late = shiftIso(today, -PENDING_ALERT_DAYS);
    const f = employeeWhere(q, scope);
    const items: {
      kind: string;
      severity: 'high' | 'medium' | 'low';
      rows: Record<string, unknown>[];
    }[] = [];
    const add = (
      kind: string,
      severity: 'high' | 'medium' | 'low',
      rows: Record<string, unknown>[],
    ) => {
      if (rows.length) items.push({ kind, severity, rows });
    };

    const tasks: Promise<void>[] = [];
    if (access.hr) {
      tasks.push(
        this.employees(q, scope).then((emps) => {
          const now = emps.filter(isEmployedNow);
          const row = (e: HrEmployee) => ({
            employeeId: e.id,
            code: e.code,
            name: e.name,
            nameEn: e.nameEn,
            department: e.department,
            departmentEn: e.departmentEn,
            date: e.contractEnd,
            days: e.contractEnd ? daysBetween(today, e.contractEnd) : null,
          });
          add(
            'contract_expired',
            'high',
            now.filter((e) => e.contractEnd && e.contractEnd < today).map(row),
          );
          add(
            'contract_ending',
            'medium',
            now
              .filter(
                (e) =>
                  e.contractEnd &&
                  e.contractEnd >= today &&
                  e.contractEnd <= soon,
              )
              .map(row),
          );
        }),
      );
    }
    if (access.documents) {
      tasks.push(
        this.dataSource
          .query<Record<string, unknown>[]>(
            `SELECT doc.id, doc.employee_id employeeId, e.code, e.name, e.name_en nameEn, doc.title, doc.document_type type,
                  DATE_FORMAT(doc.expiry_date, '%Y-%m-%d') date
             FROM employee_documents doc JOIN employees e ON e.id = doc.employee_id
            WHERE doc.deleted_at IS NULL AND doc.expiry_date IS NOT NULL AND doc.expiry_date <= ?
              AND e.employment_status IN ('active','on_leave') AND ${f.sql}
            ORDER BY doc.expiry_date`,
            [soon, ...f.params],
          )
          .then((rows) => {
            const r: Record<string, unknown>[] = rows.map((x) => ({
              ...x,
              days: daysBetween(today, String(x.date)),
            }));
            add(
              'document_expired',
              'high',
              r.filter((x) => String(x.date) < today),
            );
            add(
              'document_expiring',
              'medium',
              r.filter((x) => String(x.date) >= today),
            );
          }),
      );
    }
    if (access.leaves) {
      tasks.push(
        this.dataSource
          .query<Record<string, unknown>[]>(
            `SELECT l.id, l.employee_id employeeId, e.code, e.name, e.name_en nameEn, l.leave_type_name type,
                  DATE_FORMAT(l.from_date, '%Y-%m-%d') fromDate, DATE_FORMAT(l.created_at, '%Y-%m-%d') date
             FROM leave_requests l JOIN employees e ON e.id = l.employee_id
            WHERE l.deleted_at IS NULL AND l.status = 'pending' AND l.created_at < ? AND ${f.sql}
            ORDER BY l.created_at`,
            [late, ...f.params],
          )
          .then((rows) =>
            add(
              'leave_pending',
              'medium',
              rows.map((x) => ({
                ...x,
                days: daysBetween(String(x.date), today),
                startsSoon: String(x.fromDate) <= shiftIso(today, 2),
              })),
            ),
          ),
      );
    }
    if (access.requests) {
      tasks.push(
        this.dataSource
          .query<Record<string, unknown>[]>(
            `SELECT h.id, h.employee_id employeeId, e.code, e.name, e.name_en nameEn, h.request_type type, h.subject,
                  DATE_FORMAT(h.created_at, '%Y-%m-%d') date
             FROM hr_requests h JOIN employees e ON e.id = h.employee_id
            WHERE h.deleted_at IS NULL AND h.status IN ('new','in_progress') AND h.created_at < ? AND ${f.sql}
            ORDER BY h.created_at`,
            [late, ...f.params],
          )
          .then((rows) =>
            add(
              'request_open',
              'low',
              rows.map((x) => ({
                ...x,
                days: daysBetween(String(x.date), today),
              })),
            ),
          ),
      );
    }
    if (access.attendance) {
      tasks.push(
        this.attendanceDash
          .highAbsence(
            q,
            scope,
            shiftIso(today, -ABSENCE_ALERT_WINDOW),
            shiftIso(today, -1),
            ABSENCE_ALERT_RATE,
          )
          .then((rows) => add('high_absence', 'medium', rows)),
      );
      tasks.push(
        this.calc.defaultShift().then(async (def) => {
          if (def) return; // every employee without a shift falls back to the default one
          const rows: Record<string, unknown>[] = await this.dataSource.query<
            Record<string, unknown>[]
          >(
            `SELECT e.id employeeId, e.code, e.name, e.name_en nameEn FROM employees e
              WHERE e.attendance_enabled = 1 AND e.shift_id IS NULL AND e.employment_status IN ('active','on_leave') AND ${f.sql}
              ORDER BY e.name`,
            f.params,
          );
          add('no_shift', 'low', rows);
        }),
      );
    }
    if (access.payroll) {
      tasks.push(
        this.payrollDash
          .unpaidRuns(q, scope)
          .then((rows) => add('payroll_unpaid', 'high', rows)),
      );
      tasks.push(
        this.payrollDash
          .staleDrafts(q, scope, today)
          .then((rows) => add('payroll_draft', 'medium', rows)),
      );
    }
    await Promise.all(tasks);

    const order = { high: 0, medium: 1, low: 2 };
    items.sort(
      (a, b) =>
        order[a.severity] - order[b.severity] || b.rows.length - a.rows.length,
    );
    return {
      today,
      thresholds: {
        expiryDays: EXPIRY_ALERT_DAYS,
        pendingDays: PENDING_ALERT_DAYS,
        absenceRate: ABSENCE_ALERT_RATE,
        absenceWindow: ABSENCE_ALERT_WINDOW,
      },
      items: items.map((i) => ({
        kind: i.kind,
        severity: i.severity,
        count: i.rows.length,
        rows: i.rows,
      })),
    };
  }

  // =========================================================
  private countBy(
    list: HrEmployee[],
    key: (e: HrEmployee) => string,
    en?: (e: HrEmployee) => string | null,
  ) {
    const m = new Map<
      string,
      { key: string; nameEn: string | null; count: number }
    >();
    for (const e of list) {
      const k = key(e);
      const row = m.get(k) ?? { key: k, nameEn: en ? en(e) : null, count: 0 };
      row.count++;
      m.set(k, row);
    }
    return [...m.values()].sort((a, b) => b.count - a.count);
  }

  private departmentCounts(list: HrEmployee[]) {
    const m = new Map<
      string,
      {
        departmentId: string | null;
        name: string | null;
        nameEn: string | null;
        count: number;
      }
    >();
    for (const e of list) {
      const k = e.departmentId ?? '';
      const row = m.get(k) ?? {
        departmentId: e.departmentId,
        name: e.department,
        nameEn: e.departmentEn,
        count: 0,
      };
      row.count++;
      m.set(k, row);
    }
    return [...m.values()].sort((a, b) => b.count - a.count);
  }

  /** Every employee the caller may see and the filters select (no salary columns). */
  private async employees(
    q: HrDashboardQueryDto,
    scope: BranchScope,
  ): Promise<HrEmployee[]> {
    const f = employeeWhere(q, scope);
    const rows: Record<string, unknown>[] = await this.dataSource.query<
      Record<string, unknown>[]
    >(
      `SELECT e.id, e.code, e.name, e.name_en nameEn, e.job_title jobTitle, e.department_id departmentId, d.name department, d.name_en departmentEn,
              g.name grade, g.name_en gradeEn, e.contract_type contractType, e.employment_status status, e.gender,
              DATE_FORMAT(e.birth_date, '%Y-%m-%d') birthDate, DATE_FORMAT(e.hire_date, '%Y-%m-%d') hireDate,
              DATE_FORMAT(e.exit_date, '%Y-%m-%d') exitDate, e.exit_reason exitReason, DATE_FORMAT(e.contract_end, '%Y-%m-%d') contractEnd
         FROM employees e
         LEFT JOIN departments d ON d.id = e.department_id
         LEFT JOIN job_grades g ON g.id = e.job_grade_id
        WHERE ${f.sql}`,
      f.params,
    );
    return rows.map((r) => ({
      id: String(r.id),
      code: str(r.code),
      name: str(r.name),
      nameEn: str(r.nameEn),
      jobTitle: str(r.jobTitle),
      departmentId: str(r.departmentId),
      department: str(r.department),
      departmentEn: str(r.departmentEn),
      grade: str(r.grade),
      gradeEn: str(r.gradeEn),
      contractType: str(r.contractType),
      status: str(r.status),
      gender: str(r.gender),
      birthDate: str(r.birthDate),
      hireDate: str(r.hireDate),
      exitDate: str(r.exitDate),
      exitReason: str(r.exitReason),
      contractEnd: str(r.contractEnd),
    }));
  }

  private async branchLinks(): Promise<
    Map<string, { id: string | null; name: string | null }[]>
  > {
    const rows: Record<string, unknown>[] = await this.dataSource.query<
      Record<string, unknown>[]
    >(
      `SELECT eb.employee_id employeeId, b.id, b.name FROM employee_branches eb JOIN branches b ON b.id = eb.branch_id`,
    );
    const m = new Map<string, { id: string | null; name: string | null }[]>();
    for (const r of rows)
      m.set(String(r.employeeId), [
        ...(m.get(String(r.employeeId)) ?? []),
        { id: String(r.id), name: str(r.name) },
      ]);
    return m;
  }

  private async departments(): Promise<
    Map<
      string,
      {
        name: string;
        nameEn: string | null;
        manager: string | null;
        active: boolean;
      }
    >
  > {
    const rows: Record<string, unknown>[] = await this.dataSource.query<
      Record<string, unknown>[]
    >(
      `SELECT d.id, d.name, d.name_en nameEn, m.name manager, d.is_active active
         FROM departments d LEFT JOIN employees m ON m.id = d.manager_employee_id
        WHERE d.deleted_at IS NULL`,
    );
    return new Map(
      rows.map((r) => [
        String(r.id),
        {
          name: String(r.name),
          nameEn: str(r.nameEn),
          manager: str(r.manager),
          active: !!num(r.active),
        },
      ]),
    );
  }
}
