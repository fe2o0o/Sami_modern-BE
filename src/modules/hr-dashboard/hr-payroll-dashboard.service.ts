import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { BranchScope } from '../../common/utils/branch-scope.util';
import { FinancialCenterLedgerService } from '../financial-center/financial-center-ledger.service';
import { groupKeys } from '../sales-dashboard/sales-dashboard-math';
import { HrDashboardQueryDto } from './dto/hr-dashboard-query.dto';
import {
  compareValues,
  grossPay,
  monthStart,
  round2,
} from './hr-dashboard-math';
import {
  COUNTED_RUN,
  SqlPart,
  branchColumnWhere,
  iso,
  num,
  str,
} from './hr-dashboard-sql';

export interface PayLine {
  employeeId: string;
  code: string | null;
  name: string | null;
  department: string | null;
  month: string;
  runId: string;
  earnings: number;
  commissions: number;
  lateCommissions: number;
  manufacturingWages: number;
  bonuses: number;
  deductions: number;
  advances: number;
  net: number;
  paid: number;
  gross: number;
}

interface PayTotals {
  gross: number;
  net: number;
  earnings: number;
  commissions: number;
  lateCommissions: number;
  manufacturingWages: number;
  bonuses: number;
  deductions: number;
  advances: number;
  paid: number;
  lines: number;
}

function totalsOf(lines: PayLine[]): PayTotals {
  const t: PayTotals = {
    gross: 0,
    net: 0,
    earnings: 0,
    commissions: 0,
    lateCommissions: 0,
    manufacturingWages: 0,
    bonuses: 0,
    deductions: 0,
    advances: 0,
    paid: 0,
    lines: lines.length,
  };
  for (const l of lines) {
    t.gross += l.gross;
    t.net += l.net;
    t.earnings += l.earnings;
    t.commissions += l.commissions;
    t.lateCommissions += l.lateCommissions;
    t.manufacturingWages += l.manufacturingWages;
    t.bonuses += l.bonuses;
    t.deductions += l.deductions;
    t.advances += l.advances;
    t.paid += l.paid;
  }
  for (const k of Object.keys(t) as (keyof PayTotals)[])
    if (k !== 'lines') t[k] = round2(t[k]);
  return t;
}

/**
 * Payroll & compensation — read-only, from the payroll lines of runs that are
 * approved, partially paid or paid (a draft is not an expense yet; a reversed
 * run is cancelled). One line per employee per run, so nothing is counted
 * twice. Runs belong to a branch: the branch scope applies to the run. The
 * period selects runs by their payroll month. Department is the one stamped
 * on the line when the run was made.
 */
@Injectable()
export class HrPayrollDashboardService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly ledger: FinancialCenterLedgerService,
  ) {}

  async payroll(
    q: HrDashboardQueryDto,
    scope: BranchScope,
    opts: { perEmployee: boolean; advances: boolean },
  ) {
    const w = this.ledger.window(q);
    const [lines, cmpLines, drafts, runs] = await Promise.all([
      this.lines(q, scope, w.from, w.to),
      w.compare
        ? this.lines(q, scope, w.compare.from, w.compare.to)
        : Promise.resolve(null),
      this.draftRuns(q, scope, w.from, w.to),
      this.runs(q, scope, w.from, w.to),
    ]);
    const t = totalsOf(lines);
    const c = cmpLines ? totalsOf(cmpLines) : null;
    const employees = new Set(lines.map((l) => l.employeeId)).size;
    const cmpEmployees = cmpLines
      ? new Set(cmpLines.map((l) => l.employeeId)).size
      : null;
    const avgNet = t.lines ? round2(t.net / t.lines) : 0;
    const cmpAvgNet = c ? (c.lines ? round2(c.net / c.lines) : 0) : null;

    // Trend by payroll month (every month of the period, empty ones included).
    const trend = new Map(
      groupKeys(monthStart(w.from), w.to, 'month').map((k) => [
        k,
        [] as PayLine[],
      ]),
    );
    for (const l of lines) trend.get(l.month)?.push(l);

    const byDept = new Map<string, PayLine[]>();
    for (const l of lines) {
      const k = l.department ?? '';
      byDept.set(k, [...(byDept.get(k) ?? []), l]);
    }

    return {
      period: { from: w.from, to: w.to },
      compare: w.compare,
      kpis: {
        gross: compareValues(t.gross, c?.gross ?? null),
        net: compareValues(t.net, c?.net ?? null),
        deductions: compareValues(t.deductions, c?.deductions ?? null),
        advances: compareValues(t.advances, c?.advances ?? null),
        paid: t.paid,
        unpaid: round2(t.net - t.paid),
        employees: compareValues(employees, cmpEmployees),
        averageNet: compareValues(avgNet, cmpAvgNet),
        runs: runs.length,
        excludedDrafts: drafts,
      },
      composition: {
        earnings: t.earnings,
        commissions: t.commissions,
        lateCommissions: t.lateCommissions,
        manufacturingWages: t.manufacturingWages,
        bonuses: t.bonuses,
        deductions: t.deductions,
        advances: t.advances,
        net: t.net,
      },
      trend: [...trend.entries()].map(([month, ls]) => {
        const x = totalsOf(ls);
        return {
          bucket: month,
          gross: x.gross,
          net: x.net,
          deductions: x.deductions,
          paid: x.paid,
          employees: new Set(ls.map((l) => l.employeeId)).size,
        };
      }),
      byDepartment: [...byDept.entries()]
        .map(([name, ls]) => {
          const x = totalsOf(ls);
          return {
            department: name || null,
            employees: new Set(ls.map((l) => l.employeeId)).size,
            gross: x.gross,
            net: x.net,
            deductions: x.deductions,
            averageNet: x.lines ? round2(x.net / x.lines) : 0,
          };
        })
        .sort((a, b) => b.gross - a.gross),
      runs,
      employees: opts.perEmployee ? this.perEmployee(lines) : null,
      advances: opts.advances
        ? await this.advances(q, scope, w.from, w.to)
        : null,
    };
  }

  /** Overview figures (gross / net / unpaid / employees paid), same rules as the payroll section. */
  async summary(q: HrDashboardQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    const [lines, cmpLines] = await Promise.all([
      this.lines(q, scope, w.from, w.to),
      w.compare
        ? this.lines(q, scope, w.compare.from, w.compare.to)
        : Promise.resolve(null),
    ]);
    const t = totalsOf(lines);
    const c = cmpLines ? totalsOf(cmpLines) : null;
    return {
      gross: compareValues(t.gross, c?.gross ?? null),
      net: compareValues(t.net, c?.net ?? null),
      unpaid: round2(t.net - t.paid),
      employees: new Set(lines.map((l) => l.employeeId)).size,
    };
  }

  /** Approved runs still owed to employees (alerts). */
  async unpaidRuns(q: HrDashboardQueryDto, scope: BranchScope) {
    const b = branchColumnWhere('pr.branch_id', q, scope);
    const rows: Record<string, unknown>[] = await this.dataSource.query<
      Record<string, unknown>[]
    >(
      `SELECT pr.id, pr.run_number runNumber, pr.branch_name branch, DATE_FORMAT(pr.period_month, '%Y-%m') month, pr.status,
              pr.total_net net, pr.paid_amount paid
         FROM payroll_runs pr
        WHERE pr.deleted_at IS NULL AND pr.status IN ('approved','partially_paid') AND pr.total_net - pr.paid_amount > 0.005 AND ${b.sql}
        ORDER BY pr.period_month`,
      b.params,
    );
    return rows.map((r) => ({
      id: String(r.id),
      runNumber: str(r.runNumber),
      branch: str(r.branch),
      month: String(r.month),
      status: String(r.status),
      net: num(r.net),
      remaining: round2(num(r.net) - num(r.paid)),
    }));
  }

  /** Draft runs of months that are already over (alerts): prepared but never approved. */
  async staleDrafts(q: HrDashboardQueryDto, scope: BranchScope, today: string) {
    const b = branchColumnWhere('pr.branch_id', q, scope);
    const rows: Record<string, unknown>[] = await this.dataSource.query<
      Record<string, unknown>[]
    >(
      `SELECT pr.id, pr.run_number runNumber, pr.branch_name branch, DATE_FORMAT(pr.period_month, '%Y-%m') month, pr.total_net net
         FROM payroll_runs pr
        WHERE pr.deleted_at IS NULL AND pr.status = 'draft' AND pr.period_month < ? AND ${b.sql}
        ORDER BY pr.period_month`,
      [monthStart(today), ...b.params],
    );
    return rows.map((r) => ({
      id: String(r.id),
      runNumber: str(r.runNumber),
      branch: str(r.branch),
      month: String(r.month),
      net: num(r.net),
    }));
  }

  // =========================================================
  private attributes(q: HrDashboardQueryDto): SqlPart {
    const parts: string[] = [];
    const params: unknown[] = [];
    if (q.departmentId) {
      parts.push('e.department_id = ?');
      params.push(q.departmentId);
    }
    if (q.employmentStatus) {
      parts.push('e.employment_status = ?');
      params.push(q.employmentStatus);
    }
    if (q.contractType) {
      parts.push('e.contract_type = ?');
      params.push(q.contractType);
    }
    return { sql: parts.length ? parts.join(' AND ') : '1 = 1', params };
  }

  private async lines(
    q: HrDashboardQueryDto,
    scope: BranchScope,
    from: string,
    to: string,
  ): Promise<PayLine[]> {
    const b = branchColumnWhere('pr.branch_id', q, scope);
    const a = this.attributes(q);
    const rows: Record<string, unknown>[] = await this.dataSource.query<
      Record<string, unknown>[]
    >(
      `SELECT pl.employee_id employeeId, pl.employee_code code, pl.employee_name name, pl.department_name department,
              DATE_FORMAT(pr.period_month, '%Y-%m') month, pr.id runId,
              pl.earnings, pl.commissions, pl.late_commissions lateCommissions, pl.manufacturing_wages manufacturingWages,
              pl.bonuses, pl.deductions, pl.advances, pl.net_pay net, pl.paid_amount paid
         FROM payroll_lines pl
         JOIN payroll_runs pr ON pr.id = pl.run_id
         LEFT JOIN employees e ON e.id = pl.employee_id
        WHERE ${COUNTED_RUN} AND pl.deleted_at IS NULL
          AND pr.period_month BETWEEN ? AND ? AND ${b.sql} AND ${a.sql}`,
      [monthStart(from), to, ...b.params, ...a.params],
    );
    return rows.map((r) => {
      const l = {
        employeeId: String(r.employeeId),
        code: str(r.code),
        name: str(r.name),
        department: str(r.department),
        month: String(r.month),
        runId: String(r.runId),
        earnings: num(r.earnings),
        commissions: num(r.commissions),
        lateCommissions: num(r.lateCommissions),
        manufacturingWages: num(r.manufacturingWages),
        bonuses: num(r.bonuses),
        deductions: num(r.deductions),
        advances: num(r.advances),
        net: num(r.net),
        paid: num(r.paid),
      };
      return { ...l, gross: grossPay(l) };
    });
  }

  private async runs(
    q: HrDashboardQueryDto,
    scope: BranchScope,
    from: string,
    to: string,
  ) {
    const b = branchColumnWhere('pr.branch_id', q, scope);
    const rows: Record<string, unknown>[] = await this.dataSource.query<
      Record<string, unknown>[]
    >(
      `SELECT pr.id, pr.run_number runNumber, pr.branch_name branch, DATE_FORMAT(pr.period_month, '%Y-%m') month, pr.status,
              pr.employees_count employees,
              pr.total_deductions deductions, pr.total_net net, pr.paid_amount paid
         FROM payroll_runs pr
        WHERE ${COUNTED_RUN} AND pr.period_month BETWEEN ? AND ? AND ${b.sql}
        ORDER BY pr.period_month DESC, pr.run_number DESC`,
      [monthStart(from), to, ...b.params],
    );
    return rows.map((r) => ({
      id: String(r.id),
      runNumber: str(r.runNumber),
      branch: str(r.branch),
      month: String(r.month),
      status: String(r.status),
      employees: num(r.employees),
      net: num(r.net),
      deductions: num(r.deductions),
      paid: num(r.paid),
      remaining: round2(num(r.net) - num(r.paid)),
    }));
  }

  private async draftRuns(
    q: HrDashboardQueryDto,
    scope: BranchScope,
    from: string,
    to: string,
  ): Promise<number> {
    const b = branchColumnWhere('pr.branch_id', q, scope);
    const [r]: Record<string, unknown>[] = await this.dataSource.query<
      Record<string, unknown>[]
    >(
      `SELECT COUNT(*) n FROM payroll_runs pr WHERE pr.deleted_at IS NULL AND pr.status = 'draft' AND pr.period_month BETWEEN ? AND ? AND ${b.sql}`,
      [monthStart(from), to, ...b.params],
    );
    return num(r?.n);
  }

  /** Per-employee pay (only with `hr_salary.view`). */
  private perEmployee(lines: PayLine[]) {
    const m = new Map<string, PayLine[]>();
    for (const l of lines)
      m.set(l.employeeId, [...(m.get(l.employeeId) ?? []), l]);
    return [...m.entries()]
      .map(([id, ls]) => {
        const x = totalsOf(ls);
        const last = ls[ls.length - 1];
        return {
          employeeId: id,
          code: last.code,
          name: last.name,
          department: last.department,
          months: new Set(ls.map((l) => l.month)).size,
          gross: x.gross,
          deductions: x.deductions,
          advances: x.advances,
          net: x.net,
        };
      })
      .sort((a, b) => b.gross - a.gross);
  }

  /**
   * Employee advances (only with `advances.view`): outstanding = paid-out
   * advances not yet recovered; issued = advances paid out within the period.
   */
  private async advances(
    q: HrDashboardQueryDto,
    scope: BranchScope,
    from: string,
    to: string,
  ) {
    const b = branchColumnWhere('a.branch_id', q, scope);
    const at = this.attributes(q);
    const rows: Record<string, unknown>[] = await this.dataSource.query<
      Record<string, unknown>[]
    >(
      `SELECT a.id, a.advance_number number, a.employee_id employeeId, COALESCE(e.name, a.employee_name) name, e.code,
              a.amount, a.repaid_amount repaid, a.status, a.paid_date paidDate
         FROM employee_advances a
         LEFT JOIN employees e ON e.id = a.employee_id
        WHERE a.deleted_at IS NULL AND a.status IN ('paid','settled') AND ${b.sql} AND ${at.sql}`,
      [...b.params, ...at.params],
    );
    let outstanding = 0;
    let outstandingCount = 0;
    let issued = 0;
    let issuedCount = 0;
    const open: {
      id: string;
      number: string | null;
      employeeId: string;
      code: string | null;
      name: string | null;
      amount: number;
      repaid: number;
      remaining: number;
      paidDate: string | null;
    }[] = [];
    for (const r of rows) {
      const amount = num(r.amount);
      const repaid = num(r.repaid);
      const paidDate = iso(r.paidDate);
      if (paidDate && paidDate >= from && paidDate <= to) {
        issued += amount;
        issuedCount++;
      }
      if (String(r.status) === 'paid' && amount - repaid > 0.005) {
        outstanding += amount - repaid;
        outstandingCount++;
        open.push({
          id: String(r.id),
          number: str(r.number),
          employeeId: String(r.employeeId),
          code: str(r.code),
          name: str(r.name),
          amount,
          repaid,
          remaining: round2(amount - repaid),
          paidDate,
        });
      }
    }
    return {
      outstanding: round2(outstanding),
      outstandingCount,
      issued: round2(issued),
      issuedCount,
      open: open.sort((a, b) => b.remaining - a.remaining),
    };
  }
}
