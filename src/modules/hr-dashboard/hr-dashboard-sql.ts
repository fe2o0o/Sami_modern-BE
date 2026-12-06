import { BranchScope } from '../../common/utils/branch-scope.util';
import { HrDashboardQueryDto } from './dto/hr-dashboard-query.dto';

export interface SqlPart {
  sql: string;
  params: unknown[];
}

export const num = (v: unknown): number => Number(v ?? 0) || 0;
export const str = (v: unknown): string | null =>
  v == null
    ? null
    : typeof v === 'string'
      ? v
      : typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint'
        ? String(v)
        : JSON.stringify(v);
/** A DATE / DATETIME column as 'YYYY-MM-DD' (or null). */
export const iso = (v: unknown): string | null => {
  if (v == null) return null;
  if (v instanceof Date)
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  return (str(v) ?? '').slice(0, 10);
};

/**
 * Employees the caller may see and the filters select (alias `e`). Same rule
 * as the attendance and leave screens: an employee linked to one of the
 * caller's branches, or linked to no branch at all (company-wide staff).
 */
export function employeeWhere(
  q: HrDashboardQueryDto,
  scope: BranchScope,
  alias = 'e',
): SqlPart {
  const parts = [`${alias}.deleted_at IS NULL`];
  const params: unknown[] = [];
  const noBranch = `NOT EXISTS (SELECT 1 FROM employee_branches ebn WHERE ebn.employee_id = ${alias}.id)`;
  if (scope !== null) {
    if (!scope.length) parts.push('1 = 0');
    else {
      parts.push(
        `(EXISTS (SELECT 1 FROM employee_branches ebs WHERE ebs.employee_id = ${alias}.id AND ebs.branch_id IN (${scope.map(() => '?').join(',')})) OR ${noBranch})`,
      );
      params.push(...scope);
    }
  }
  if (q.branchId) {
    parts.push(
      `(EXISTS (SELECT 1 FROM employee_branches ebf WHERE ebf.employee_id = ${alias}.id AND ebf.branch_id = ?) OR ${noBranch})`,
    );
    params.push(q.branchId);
  }
  if (q.departmentId) {
    parts.push(`${alias}.department_id = ?`);
    params.push(q.departmentId);
  }
  if (q.employmentStatus) {
    parts.push(`${alias}.employment_status = ?`);
    params.push(q.employmentStatus);
  }
  if (q.contractType) {
    parts.push(`${alias}.contract_type = ?`);
    params.push(q.contractType);
  }
  return { sql: parts.join(' AND '), params };
}

/** Payroll runs / advances: the run's own branch within the caller's scope and the branch filter. */
export function branchColumnWhere(
  col: string,
  q: HrDashboardQueryDto,
  scope: BranchScope,
): SqlPart {
  const parts: string[] = [];
  const params: unknown[] = [];
  if (scope !== null) {
    if (!scope.length) parts.push('1 = 0');
    else {
      parts.push(`${col} IN (${scope.map(() => '?').join(',')})`);
      params.push(...scope);
    }
  }
  if (q.branchId) {
    parts.push(`${col} = ?`);
    params.push(q.branchId);
  }
  return { sql: parts.length ? parts.join(' AND ') : '1 = 1', params };
}

/** "Employed now": still active or on leave (current status). */
export const EMPLOYED_NOW = `e.employment_status IN ('active','on_leave')`;
/** Payroll runs that are real expense: approved and onward, never drafts or reversed runs. */
export const COUNTED_RUN = `pr.deleted_at IS NULL AND pr.status IN ('approved','partially_paid','paid')`;
