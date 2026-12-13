import { assertWholeQuantities } from '../unit/unit-quantity.check';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource, EntityManager, In, IsNull } from 'typeorm';
import { BranchScope, isWithinBranchScope } from '../../common/utils/branch-scope.util';
import { paginate } from '../../common/utils/pagination.util';
import { SequenceService } from '../sequence/sequence.service';
import { Employee } from '../employee/entities/employee.entity';
import { Product } from '../product/entities/product.entity';
import { ProductType } from '../product/enums/product-type.enum';
import { Warehouse } from '../warehouse/entities/warehouse.entity';
import { User } from '../user/entities/user.entity';
import { FiscalYear } from '../fiscal-year/entities/fiscal-year.entity';
import { AccountingPeriod } from '../accounting-period/entities/accounting-period.entity';
import { AccountingSetting } from '../accounting-setting/entities/accounting-setting.entity';
import { InventoryAdjustment } from '../inventory-adjustment/entities/inventory-adjustment.entity';
import { InventoryAdjustmentItem } from '../inventory-adjustment/entities/inventory-adjustment-item.entity';
import { AdjustmentType, InventoryAdjustmentStatus } from '../inventory-adjustment/enums/inventory-adjustment.enum';
import {
  InventoryAdjustmentPostingService,
  STOCK_AUDIT_SOURCE,
} from '../inventory-adjustment/inventory-adjustment-posting.service';
import { StockAudit } from './entities/stock-audit.entity';
import { StockAuditBranch } from './entities/stock-audit-branch.entity';
import { StockAuditSheet } from './entities/stock-audit-sheet.entity';
import { StockAuditAssignee } from './entities/stock-audit-assignee.entity';
import { StockAuditLine } from './entities/stock-audit-line.entity';
import { StockAuditEntry } from './entities/stock-audit-entry.entity';
import {
  HIGHLIGHT_VARIANCE_PCT,
  HIGHLIGHT_VARIANCE_VALUE,
  OPEN_SHEET_STATUSES,
  StockAuditEntryMode,
  StockAuditEntrySource,
  StockAuditLineStatus,
  StockAuditSheetStatus,
  StockAuditStatus,
} from './stock-audit.enum';
import {
  AddAuditWarehousesDto,
  ApproveSheetDto,
  AssignEmployeesDto,
  CancelDto,
  CreateStockAuditDto,
  ReturnSheetDto,
  ReverseSheetDto,
  SaveCountsDto,
  SaveReasonsDto,
  StockAuditQueryDto,
  SubmitSheetDto,
  UpdateAuditBranchDto,
  UpdateSheetDto,
  UpdateStockAuditDto,
} from './dto/stock-audit.dto';

const EPS = 1e-6;
const round2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;
const round3 = (v: number) => Math.round((v + Number.EPSILON) * 1000) / 1000;
const today = () => new Date().toISOString().slice(0, 10);

/**
 * Who is acting on a sheet. ERP: the signed-in user (+ their linked employee).
 * Portal: the employee (+ their linked user, if any).
 */
export interface AuditActor {
  userId: string | null;
  employeeId: string | null;
  source: StockAuditEntrySource;
  /** ERP branch scope; null = all branches (the portal relies on assignment only). */
  scope: BranchScope;
  /** `stock_audits.manage` (or super-admin): may count any sheet in scope. */
  canManage: boolean;
  /** May see system quantities, variances and values on a blind audit. */
  seeSystem: boolean;
  /** Super-admin: not bound by «who counted cannot approve». */
  isSuperAdmin?: boolean;
}

/**
 * «جرد المخزون»: audit → branch parts → one sheet per warehouse. Each sheet is
 * counted by its assignees (ERP or employee portal), submitted, then approved —
 * approval creates and posts that sheet's own inventory adjustment in the same
 * transaction (D4). Reversal undoes that adjustment; the sheet stays as history.
 */
@Injectable()
export class StockAuditService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly sequences: SequenceService,
    private readonly posting: InventoryAdjustmentPostingService,
  ) {}

  // =========================================================
  // OPTIONS (create / assign screens)
  // =========================================================

  /** Active warehouses in scope, with their branch and whether one is already in an open audit sheet. */
  async warehouseOptions(scope: BranchScope) {
    const rows: { id: string; code: string; name: string; branch_id: string | null; branch_name: string | null; open_sheet: string | null }[] =
      await this.dataSource.query(
        `SELECT w.id, w.code, w.name, w.branch_id, b.name AS branch_name,
                (SELECT s.sheet_number FROM stock_audit_sheets s WHERE s.warehouse_id = w.id AND s.deleted_at IS NULL AND s.status IN (?) LIMIT 1) AS open_sheet
           FROM warehouses w LEFT JOIN branches b ON b.id = w.branch_id
          WHERE w.deleted_at IS NULL AND w.is_active = 1
          ORDER BY b.name, w.name`,
        [OPEN_SHEET_STATUSES],
      );
    return rows
      .filter((r) => isWithinBranchScope(r.branch_id, scope))
      .map((r) => ({ id: r.id, code: r.code, name: r.name, branchId: r.branch_id, branchName: r.branch_name, openSheetNumber: r.open_sheet }));
  }

  /** Active employees who work in a branch (no branches = every branch). */
  async employeeOptions(branchId: string | null, scope: BranchScope) {
    if (branchId && !isWithinBranchScope(branchId, scope)) throw new NotFoundException('الفرع غير موجود');
    const rows: { id: string; code: string; name: string; job_title: string | null; user_id: string | null }[] = await this.dataSource.query(
      `SELECT e.id, e.code, e.name, e.job_title, e.user_id FROM employees e
        WHERE e.deleted_at IS NULL AND e.is_active = 1
          AND (NOT EXISTS (SELECT 1 FROM employee_branches eb WHERE eb.employee_id = e.id)
               ${branchId ? 'OR EXISTS (SELECT 1 FROM employee_branches eb2 WHERE eb2.employee_id = e.id AND eb2.branch_id = ?)' : ''})
        ORDER BY e.name`,
      branchId ? [branchId] : [],
    );
    return rows.map((r) => ({ id: r.id, code: r.code, name: r.name, jobTitle: r.job_title, hasUser: !!r.user_id }));
  }

  // =========================================================
  // AUDIT HEADER
  // =========================================================

  async findAll(q: StockAuditQueryDto, scope: BranchScope) {
    const qb = this.dataSource.getRepository(StockAudit).createQueryBuilder('a');
    if (scope !== null || q.branchId) {
      const ids = scope === null ? [q.branchId!] : q.branchId ? scope.filter((b) => b === q.branchId) : scope;
      if (!ids.length) return paginate([], 0, q.page, q.perPage);
      qb.andWhere(
        'EXISTS (SELECT 1 FROM stock_audit_branches p WHERE p.stock_audit_id = a.id AND p.deleted_at IS NULL AND p.branch_id IN (:...pb))',
        { pb: ids },
      );
    }
    if (q.status) qb.andWhere('a.status = :st', { st: q.status });
    if (q.dateFrom) qb.andWhere('COALESCE(a.plannedDate, DATE(a.createdAt)) >= :df', { df: q.dateFrom.slice(0, 10) });
    if (q.dateTo) qb.andWhere('COALESCE(a.plannedDate, DATE(a.createdAt)) <= :dt', { dt: q.dateTo.slice(0, 10) });
    if (q.search?.trim()) qb.andWhere('(a.auditNumber LIKE :s OR a.title LIKE :s)', { s: `%${q.search.trim()}%` });
    qb.orderBy('a.createdAt', 'DESC').skip(q.skip).take(q.perPage);
    const [rows, total] = await qb.getManyAndCount();
    const users = await this.names('users', rows.map((r) => r.createdBy));
    return paginate(
      rows.map((r) => ({ ...r, createdByName: r.createdBy ? users.get(r.createdBy) ?? null : null })),
      total,
      q.page,
      q.perPage,
    );
  }

  /** The audit tree: branch parts → warehouse sheets (only the caller's branches). */
  async findOne(id: string, scope: BranchScope, seeValues = true) {
    const audit = await this.dataSource.getRepository(StockAudit).findOne({ where: { id } });
    if (!audit) throw new NotFoundException('الجرد غير موجود');
    const parts = (await this.dataSource.getRepository(StockAuditBranch).find({ where: { stockAuditId: id }, order: { branchName: 'ASC' } }))
      .filter((p) => scope === null || isWithinBranchScope(p.branchId, scope));
    if (!parts.length && scope !== null) throw new NotFoundException('الجرد غير موجود');
    const sheets = parts.length
      ? await this.dataSource.getRepository(StockAuditSheet).find({
          where: { auditBranchId: In(parts.map((p) => p.id)) },
          order: { sheetNumber: 'ASC' },
        })
      : [];
    const assignees = sheets.length
      ? await this.dataSource.getRepository(StockAuditAssignee).find({ where: { sheetId: In(sheets.map((s) => s.id)) } })
      : [];
    const employees = await this.names('employees', [...assignees.map((a) => a.employeeId), ...parts.map((p) => p.supervisorEmployeeId)]);
    const users = await this.names('users', [audit.createdBy, audit.cancelledBy, ...sheets.flatMap((s) => [s.approvedBy, s.submittedBy, s.reversedBy])]);
    const hide = !seeValues && audit.blind;
    return {
      ...audit,
      createdByName: audit.createdBy ? users.get(audit.createdBy) ?? null : null,
      cancelledByName: audit.cancelledBy ? users.get(audit.cancelledBy) ?? null : null,
      branches: parts.map((p) => ({
        ...p,
        supervisorName: p.supervisorEmployeeId ? employees.get(p.supervisorEmployeeId) ?? null : null,
        sheets: sheets
          .filter((s) => s.auditBranchId === p.id)
          .map((s) => {
            const closed = s.status === StockAuditSheetStatus.APPROVED || s.status === StockAuditSheetStatus.REVERSED;
            const sheet = {
              ...s,
              approvedByName: s.approvedBy ? users.get(s.approvedBy) ?? null : null,
              submittedByName: s.submittedByEmployeeId
                ? employees.get(s.submittedByEmployeeId) ?? null
                : s.submittedBy ? users.get(s.submittedBy) ?? null : null,
              assignees: assignees
                .filter((a) => a.sheetId === s.id)
                .map((a) => ({ employeeId: a.employeeId, name: employees.get(a.employeeId) ?? null })),
            };
            return hide && !closed ? this.stripValues(sheet) : sheet;
          }),
      })),
    };
  }

  async create(dto: CreateStockAuditDto, actorId: string | undefined, scope: BranchScope) {
    return this.dataSource.transaction(async (m) => {
      const warehouses = await this.loadWarehouses(dto.warehouseIds, scope, m);
      await this.assertNoOpenSheet(warehouses.map((w) => w.id), m);
      const year = new Date().getFullYear();
      const seq = await this.sequences.next(`INV-AUD:${year}`, m);
      const audit = await m.getRepository(StockAudit).save(
        m.getRepository(StockAudit).create({
          auditNumber: `INV-AUD-${year}-${String(seq).padStart(4, '0')}`,
          title: dto.title.trim(),
          plannedDate: dto.plannedDate?.slice(0, 10) ?? null,
          status: StockAuditStatus.DRAFT,
          blind: dto.blind ?? true,
          categoryIds: dto.categoryIds?.length ? dto.categoryIds : null,
          notes: dto.notes ?? null,
          createdBy: actorId ?? null,
        }),
      );
      await this.addSheets(audit, warehouses, !!dto.freezeStock, actorId, m);
      await this.rollup(audit.id, m);
      return { id: audit.id, auditNumber: audit.auditNumber };
    });
  }

  async update(id: string, dto: UpdateStockAuditDto, actorId: string | undefined, scope: BranchScope) {
    return this.dataSource.transaction(async (m) => {
      const audit = await this.lockAudit(id, scope, m);
      if (audit.status !== StockAuditStatus.DRAFT && (dto.blind !== undefined || dto.categoryIds !== undefined)) {
        throw new BadRequestException('لا يمكن تغيير نوع العدّ أو التصنيفات بعد بدء الجرد');
      }
      this.assertAuditOpen(audit);
      if (dto.title !== undefined) audit.title = dto.title.trim();
      if (dto.plannedDate !== undefined) audit.plannedDate = dto.plannedDate?.slice(0, 10) ?? null;
      if (dto.blind !== undefined) audit.blind = dto.blind;
      if (dto.categoryIds !== undefined) audit.categoryIds = dto.categoryIds?.length ? dto.categoryIds : null;
      if (dto.notes !== undefined) audit.notes = dto.notes ?? null;
      audit.updatedBy = actorId ?? null;
      await m.getRepository(StockAudit).save(audit);
      return { id };
    });
  }

  async addWarehouses(id: string, dto: AddAuditWarehousesDto, actorId: string | undefined, scope: BranchScope) {
    return this.dataSource.transaction(async (m) => {
      const audit = await this.lockAudit(id, scope, m);
      this.assertAuditOpen(audit);
      const warehouses = await this.loadWarehouses(dto.warehouseIds, scope, m);
      await this.assertNoOpenSheet(warehouses.map((w) => w.id), m);
      await this.addSheets(audit, warehouses, !!dto.freezeStock, actorId, m);
      await this.rollup(audit.id, m);
      return { id };
    });
  }

  async cancelAudit(id: string, dto: CancelDto, actorId: string | undefined, scope: BranchScope) {
    return this.dataSource.transaction(async (m) => {
      const audit = await this.lockAudit(id, scope, m);
      this.assertAuditOpen(audit);
      const sheets = await m.getRepository(StockAuditSheet).find({ where: { stockAuditId: id } });
      if (sheets.some((s) => s.status === StockAuditSheetStatus.APPROVED || s.status === StockAuditSheetStatus.REVERSED)) {
        throw new BadRequestException('في الجرد أوراق معتمدة — ألغِ الأوراق المتبقية كلٌّ على حدة');
      }
      for (const s of sheets) {
        if (s.status === StockAuditSheetStatus.CANCELLED) continue;
        Object.assign(s, { status: StockAuditSheetStatus.CANCELLED, cancelledAt: new Date(), cancelledBy: actorId ?? null });
        await m.getRepository(StockAuditSheet).save(s);
      }
      await this.rollup(id, m);
      Object.assign(audit, {
        status: StockAuditStatus.CANCELLED,
        cancelledAt: new Date(),
        cancelledBy: actorId ?? null,
        cancelReason: dto.reason ?? null,
      });
      await m.getRepository(StockAudit).update(id, {
        status: StockAuditStatus.CANCELLED,
        cancelledAt: audit.cancelledAt,
        cancelledBy: audit.cancelledBy,
        cancelReason: audit.cancelReason,
      });
      return { id };
    });
  }

  // =========================================================
  // BRANCH PARTS + ASSIGNMENT
  // =========================================================

  async updateBranch(partId: string, dto: UpdateAuditBranchDto, scope: BranchScope) {
    return this.dataSource.transaction(async (m) => {
      const part = await m.getRepository(StockAuditBranch).findOne({ where: { id: partId } });
      if (!part || !isWithinBranchScope(part.branchId, scope)) throw new NotFoundException('فرع الجرد غير موجود');
      let newSupervisor: string | null = null;
      if (dto.supervisorEmployeeId !== undefined) {
        if (dto.supervisorEmployeeId) await this.assertEmployeesFit([dto.supervisorEmployeeId], part.branchId, m);
        if (dto.supervisorEmployeeId && dto.supervisorEmployeeId !== part.supervisorEmployeeId) newSupervisor = dto.supervisorEmployeeId;
        part.supervisorEmployeeId = dto.supervisorEmployeeId ?? null;
      }
      await m.getRepository(StockAuditBranch).save(part);
      return { id: partId, newSupervisor };
    });
  }

  /** Same assignees on every open sheet of a branch part. */
  async assignBranch(partId: string, dto: AssignEmployeesDto, actorId: string | undefined, scope: BranchScope) {
    return this.dataSource.transaction(async (m) => {
      const part = await m.getRepository(StockAuditBranch).findOne({ where: { id: partId } });
      if (!part || !isWithinBranchScope(part.branchId, scope)) throw new NotFoundException('فرع الجرد غير موجود');
      const sheets = await m.getRepository(StockAuditSheet).find({ where: { auditBranchId: partId, status: In(OPEN_SHEET_STATUSES) } });
      if (!sheets.length) throw new BadRequestException('لا توجد أوراق جرد مفتوحة في هذا الفرع');
      await this.assertEmployeesFit(dto.employeeIds, part.branchId, m);
      const assigned: { sheetId: string; employeeIds: string[] }[] = [];
      for (const s of sheets) assigned.push({ sheetId: s.id, employeeIds: await this.replaceAssignees(s.id, dto.employeeIds, actorId, m) });
      return { id: partId, sheets: sheets.length, assigned };
    });
  }

  async assignSheet(sheetId: string, dto: AssignEmployeesDto, actorId: string | undefined, scope: BranchScope) {
    return this.dataSource.transaction(async (m) => {
      const sheet = await this.lockSheet(sheetId, m);
      if (!isWithinBranchScope(sheet.branchId, scope)) throw new NotFoundException('ورقة الجرد غير موجودة');
      if (!OPEN_SHEET_STATUSES.includes(sheet.status)) throw new BadRequestException('لا يمكن تغيير المكلّفين بعد اعتماد الورقة أو إلغائها');
      await this.assertEmployeesFit(dto.employeeIds, sheet.branchId, m);
      const added = await this.replaceAssignees(sheet.id, dto.employeeIds, actorId, m);
      return { id: sheetId, assigned: [{ sheetId, employeeIds: added }] };
    });
  }

  async updateSheet(sheetId: string, dto: UpdateSheetDto, actorId: string | undefined, scope: BranchScope) {
    return this.dataSource.transaction(async (m) => {
      const sheet = await this.lockSheet(sheetId, m);
      if (!isWithinBranchScope(sheet.branchId, scope)) throw new NotFoundException('ورقة الجرد غير موجودة');
      if (!OPEN_SHEET_STATUSES.includes(sheet.status)) throw new BadRequestException('ورقة الجرد مغلقة');
      if (dto.freezeStock !== undefined) sheet.freezeStock = dto.freezeStock;
      if (dto.notes !== undefined) sheet.notes = dto.notes ?? null;
      sheet.updatedBy = actorId ?? null;
      await m.getRepository(StockAuditSheet).save(sheet);
      return { id: sheetId };
    });
  }

  async cancelSheet(sheetId: string, dto: CancelDto, actorId: string | undefined, scope: BranchScope) {
    return this.dataSource.transaction(async (m) => {
      const sheet = await this.lockSheet(sheetId, m);
      if (!isWithinBranchScope(sheet.branchId, scope)) throw new NotFoundException('ورقة الجرد غير موجودة');
      if (!OPEN_SHEET_STATUSES.includes(sheet.status)) throw new BadRequestException('لا يمكن إلغاء ورقة معتمدة أو ملغاة');
      Object.assign(sheet, {
        status: StockAuditSheetStatus.CANCELLED,
        cancelledAt: new Date(),
        cancelledBy: actorId ?? null,
        notes: dto.reason ? [sheet.notes, `إلغاء: ${dto.reason}`].filter(Boolean).join('\n') : sheet.notes,
      });
      await m.getRepository(StockAuditSheet).save(sheet);
      await this.rollup(sheet.stockAuditId, m);
      return { id: sheetId };
    });
  }

  // =========================================================
  // COUNTING (ERP + portal)
  // =========================================================

  /** Sheets the actor counts: assigned to their employee, or in a branch part they supervise. */
  async mySheets(actor: AuditActor, includeClosed = false) {
    if (!actor.employeeId) return [];
    const statuses = includeClosed
      ? [...OPEN_SHEET_STATUSES, StockAuditSheetStatus.APPROVED]
      : OPEN_SHEET_STATUSES;
    const rows: {
      id: string; sheet_number: string; status: StockAuditSheetStatus; warehouse_id: string; warehouse_name: string | null;
      count_date: string | null; lines_count: number; counted_lines: number; return_note: string | null; freeze_stock: number;
      audit_title: string; audit_number: string; branch_name: string | null;
    }[] = await this.dataSource.query(
      `SELECT s.id, s.sheet_number, s.status, s.warehouse_id, s.warehouse_name, s.count_date, s.lines_count, s.counted_lines,
              s.return_note, s.freeze_stock, a.title AS audit_title, a.audit_number, p.branch_name
         FROM stock_audit_sheets s
         JOIN stock_audits a ON a.id = s.stock_audit_id
         JOIN stock_audit_branches p ON p.id = s.audit_branch_id
        WHERE s.deleted_at IS NULL AND a.deleted_at IS NULL AND a.status <> ? AND s.status IN (?)
          AND (p.supervisor_employee_id = ?
               OR EXISTS (SELECT 1 FROM stock_audit_assignees x WHERE x.sheet_id = s.id AND x.employee_id = ? AND x.deleted_at IS NULL))
        ORDER BY s.created_at DESC`,
      [StockAuditStatus.CANCELLED, statuses, actor.employeeId, actor.employeeId],
    );
    return rows.map((s) => ({
      id: s.id,
      sheetNumber: s.sheet_number,
      status: s.status,
      auditTitle: s.audit_title,
      auditNumber: s.audit_number,
      branchName: s.branch_name,
      warehouseId: s.warehouse_id,
      warehouseName: s.warehouse_name,
      countDate: s.count_date,
      linesCount: Number(s.lines_count),
      countedLines: Number(s.counted_lines),
      returnNote: s.status === StockAuditSheetStatus.COUNTING ? s.return_note : null,
      freezeStock: !!Number(s.freeze_stock),
    }));
  }

  /** A sheet with its lines. Blind sheets hide system figures from counters until approved. */
  async sheetDetail(sheetId: string, actor: AuditActor) {
    const sheet = await this.dataSource.getRepository(StockAuditSheet).findOne({ where: { id: sheetId } });
    if (!sheet) throw new NotFoundException('ورقة الجرد غير موجودة');
    const audit = await this.dataSource.getRepository(StockAudit).findOneOrFail({ where: { id: sheet.stockAuditId } });
    const part = await this.dataSource.getRepository(StockAuditBranch).findOneOrFail({ where: { id: sheet.auditBranchId } });
    const isCounter = await this.isCounter(sheet, part, actor);
    if (!isWithinBranchScope(sheet.branchId, actor.scope) && !isCounter) throw new NotFoundException('ورقة الجرد غير موجودة');
    if (actor.source === StockAuditEntrySource.PORTAL && !isCounter) throw new NotFoundException('ورقة الجرد غير موجودة');

    const closed = sheet.status === StockAuditSheetStatus.APPROVED || sheet.status === StockAuditSheetStatus.REVERSED;
    const showSystem =
      actor.source !== StockAuditEntrySource.PORTAL && (closed || !audit.blind || actor.seeSystem);
    const lines = await this.dataSource.getRepository(StockAuditLine).find({ where: { sheetId }, order: { lineNumber: 'ASC' } });
    const assignees = await this.dataSource.getRepository(StockAuditAssignee).find({ where: { sheetId } });
    const employees = await this.names('employees', [
      ...assignees.map((a) => a.employeeId),
      ...lines.map((l) => l.lastCountedByEmployeeId),
      sheet.submittedByEmployeeId,
      sheet.startedByEmployeeId,
      part.supervisorEmployeeId,
    ]);
    const users = await this.names('users', [
      sheet.approvedBy, sheet.submittedBy, sheet.returnedBy, sheet.reversedBy, sheet.startedBy, ...lines.map((l) => l.lastCountedBy),
    ]);
    const who = (empId: string | null, userId: string | null) =>
      (empId && employees.get(empId)) || (userId && users.get(userId)) || null;

    const open = sheet.status === StockAuditSheetStatus.COUNTING || sheet.status === StockAuditSheetStatus.SUBMITTED;
    const after = showSystem && open ? await this.movementsAfterCount(sheet) : new Map<string, { in: number; out: number }>();

    const header = {
      ...(showSystem ? sheet : this.stripValues(sheet)),
      auditId: audit.id,
      auditNumber: audit.auditNumber,
      auditTitle: audit.title,
      auditStatus: audit.status,
      blind: audit.blind,
      branchName: part.branchName,
      supervisorName: part.supervisorEmployeeId ? employees.get(part.supervisorEmployeeId) ?? null : null,
      startedByName: who(sheet.startedByEmployeeId, sheet.startedBy),
      submittedByName: who(sheet.submittedByEmployeeId, sheet.submittedBy),
      approvedByName: sheet.approvedBy ? users.get(sheet.approvedBy) ?? null : null,
      returnedByName: sheet.returnedBy ? users.get(sheet.returnedBy) ?? null : null,
      reversedByName: sheet.reversedBy ? users.get(sheet.reversedBy) ?? null : null,
      assignees: assignees.map((a) => ({ employeeId: a.employeeId, name: employees.get(a.employeeId) ?? null })),
      showSystem,
      canCount: isCounter || actor.canManage,
    };
    return {
      sheet: header,
      lines: lines.map((l) => {
        const base = {
          id: l.id,
          lineNumber: l.lineNumber,
          productId: l.productId,
          productCode: l.productCode,
          barcode: l.barcode,
          productName: l.productName,
          unitName: l.unitName,
          categoryName: l.categoryName,
          isExtra: l.isExtra,
          countedQty: l.countedQty,
          lineStatus: l.lineStatus,
          recountOpen: l.recountOpen,
          location: l.location,
          reasonCode: l.reasonCode,
          note: l.note,
          lastCountedAt: l.lastCountedAt,
          lastCountedByName: who(l.lastCountedByEmployeeId, l.lastCountedBy),
        };
        if (!showSystem) return base;
        return {
          ...base,
          snapshotQty: l.snapshotQty,
          snapshotMtoQty: l.snapshotMtoQty,
          snapshotReservedQty: l.snapshotReservedQty,
          expectedQty: l.expectedQty,
          varianceQty: l.varianceQty,
          unitCost: l.unitCost,
          varianceValue: l.varianceValue,
          mtoFlag: l.mtoFlag,
          highlight: this.isHighlighted(l),
          belowReserved: l.countedQty !== null && l.countedQty + EPS < l.snapshotReservedQty,
          movedInAfterCount: after.get(l.id)?.in ?? 0,
          movedOutAfterCount: after.get(l.id)?.out ?? 0,
        };
      }),
    };
  }

  /**
   * Variance report of an audit (sheets in scope): every counted line whose
   * count differs from the system, with its sheet / branch / warehouse.
   * Values are always included — the controller allows it to approvers / managers only.
   */
  async variances(id: string, scope: BranchScope) {
    const audit = await this.findOne(id, scope, true);
    const sheets = audit.branches.flatMap((b) => b.sheets.map((s) => ({ ...s, branchName: b.branchName })));
    const counted = sheets.filter((s) => s.status !== StockAuditSheetStatus.PENDING && s.status !== StockAuditSheetStatus.CANCELLED);
    const lines = counted.length
      ? await this.dataSource.getRepository(StockAuditLine).find({ where: { sheetId: In(counted.map((s) => s.id)) }, order: { lineNumber: 'ASC' } })
      : [];
    const sheetById = new Map(counted.map((s) => [s.id, s]));
    return {
      audit: { id: audit.id, auditNumber: audit.auditNumber, title: audit.title, status: audit.status, blind: audit.blind, createdAt: audit.createdAt },
      sheets: sheets.map((s) => ({
        id: s.id,
        sheetNumber: s.sheetNumber,
        branchName: s.branchName,
        warehouseName: s.warehouseName,
        status: s.status,
        countDate: s.countDate,
        linesCount: s.linesCount,
        countedLines: s.countedLines,
        varianceLines: s.varianceLines,
        flaggedLines: s.flaggedLines,
        shortageQty: s.shortageQty,
        shortageValue: s.shortageValue,
        surplusQty: s.surplusQty,
        surplusValue: s.surplusValue,
        netValue: s.netValue,
        adjustmentNumber: s.adjustmentNumber,
      })),
      lines: lines
        .filter((l) => l.countedQty !== null && Math.abs(l.varianceQty) > EPS)
        .map((l) => {
          const s = sheetById.get(l.sheetId)!;
          return {
            sheetId: l.sheetId,
            sheetNumber: s.sheetNumber,
            sheetStatus: s.status,
            branchName: s.branchName,
            warehouseName: s.warehouseName,
            productCode: l.productCode,
            barcode: l.barcode,
            productName: l.productName,
            unitName: l.unitName,
            categoryName: l.categoryName,
            location: l.location,
            isExtra: l.isExtra,
            expectedQty: l.expectedQty,
            countedQty: l.countedQty,
            varianceQty: l.varianceQty,
            unitCost: l.unitCost,
            varianceValue: l.varianceValue,
            mtoFlag: l.mtoFlag,
            reasonCode: l.reasonCode,
            note: l.note,
          };
        }),
    };
  }

  /** The sheet, after checking the actor may enter counts on it now (Excel preview). */
  async countableSheet(sheetId: string, actor: AuditActor) {
    const sheet = await this.dataSource.getRepository(StockAuditSheet).findOne({ where: { id: sheetId } });
    if (!sheet) throw new NotFoundException('ورقة الجرد غير موجودة');
    await this.assertCounter(sheet, actor, this.dataSource.manager);
    if (sheet.status !== StockAuditSheetStatus.COUNTING) throw new BadRequestException('ورقة الجرد ليست في مرحلة العدّ');
    return sheet;
  }

  /** The entry trail of one line (ERP, system view only). */
  async lineEntries(sheetId: string, lineId: string, scope: BranchScope) {
    const sheet = await this.dataSource.getRepository(StockAuditSheet).findOne({ where: { id: sheetId } });
    if (!sheet || !isWithinBranchScope(sheet.branchId, scope)) throw new NotFoundException('ورقة الجرد غير موجودة');
    const rows = await this.dataSource.getRepository(StockAuditEntry).find({ where: { sheetId, lineId }, order: { createdAt: 'DESC' } });
    const employees = await this.names('employees', rows.map((r) => r.employeeId));
    const users = await this.names('users', rows.map((r) => r.userId));
    return rows.map((r) => ({
      id: r.id,
      qty: r.qty,
      mode: r.mode,
      resultingQty: r.resultingQty,
      source: r.source,
      enteredAt: r.createdAt,
      byName: (r.employeeId && employees.get(r.employeeId)) || (r.userId && users.get(r.userId)) || null,
    }));
  }

  /** «بدء العد» — snapshot of the warehouse; the sheet becomes `counting`. */
  async start(sheetId: string, actor: AuditActor) {
    return this.dataSource.transaction(async (m) => {
      const sheet = await this.lockSheet(sheetId, m);
      await this.assertCounter(sheet, actor, m);
      if (sheet.status !== StockAuditSheetStatus.PENDING) throw new BadRequestException('بدأ العدّ في هذه الورقة بالفعل');
      const audit = await m.getRepository(StockAudit).findOneOrFail({ where: { id: sheet.stockAuditId } });
      if (audit.status === StockAuditStatus.CANCELLED) throw new BadRequestException('الجرد ملغى');

      const categoryIds = audit.categoryIds?.length ? await this.categorySubtree(audit.categoryIds, m) : null;
      const rows: {
        product_id: string; quantity: string; reserved_quantity: string; avg_cost: string; mto_quantity: string;
        code: string; barcode: string | null; name: string; cost_price: string; unit_name: string | null; category_name: string | null;
      }[] = await m.query(
        `SELECT ws.product_id, ws.quantity, ws.reserved_quantity, ws.avg_cost, ws.mto_quantity,
                p.code, p.barcode, p.name, p.cost_price, u.name AS unit_name, c.name AS category_name
           FROM warehouse_stock ws
           JOIN products p ON p.id = ws.product_id AND p.deleted_at IS NULL
           LEFT JOIN units u ON u.id = p.unit_id
           LEFT JOIN product_categories c ON c.id = p.category_id
          WHERE ws.warehouse_id = ? AND ws.deleted_at IS NULL
            AND (ws.quantity <> 0 OR ws.mto_quantity <> 0 OR ws.reserved_quantity <> 0)
            AND p.track_inventory = 1 AND p.product_type <> ?
            ${categoryIds ? `AND p.category_id IN (${categoryIds.map(() => '?').join(',')})` : ''}
          ORDER BY c.name, p.name`,
        [sheet.warehouseId, ProductType.SERVICE, ...(categoryIds ?? [])],
      );
      const repo = m.getRepository(StockAuditLine);
      await repo.delete({ sheetId: sheet.id });
      let n = 0;
      const lines = rows.map((r) =>
        repo.create({
          sheetId: sheet.id,
          lineNumber: ++n,
          productId: r.product_id,
          productCode: r.code,
          barcode: r.barcode,
          productName: r.name,
          unitName: r.unit_name,
          categoryName: r.category_name,
          isExtra: false,
          snapshotQty: round3(Number(r.quantity)),
          snapshotMtoQty: round3(Number(r.mto_quantity)),
          snapshotReservedQty: round3(Number(r.reserved_quantity)),
          unitCost: Number(r.avg_cost) > 0 ? round2(Number(r.avg_cost)) : round2(Number(r.cost_price) || 0),
          expectedQty: null,
          countedQty: null,
          lineStatus: StockAuditLineStatus.PENDING,
        }),
      );
      for (let i = 0; i < lines.length; i += 500) await repo.save(lines.slice(i, i + 500));

      const now = new Date();
      Object.assign(sheet, {
        status: StockAuditSheetStatus.COUNTING,
        snapshotAt: now,
        countDate: today(),
        startedAt: now,
        startedBy: actor.userId,
        startedByEmployeeId: actor.employeeId,
      });
      await m.getRepository(StockAuditSheet).save(sheet);
      await this.recomputeSheet(sheet.id, m);
      await this.rollup(sheet.stockAuditId, m);
      return { id: sheet.id, lines: lines.length };
    });
  }

  /** Enter counts (set or add) by line, product or code / barcode. */
  async saveCounts(sheetId: string, dto: SaveCountsDto, actor: AuditActor) {
    return this.dataSource.transaction(async (m) => {
      const sheet = await this.lockSheet(sheetId, m);
      await this.assertCounter(sheet, actor, m);
      if (sheet.status !== StockAuditSheetStatus.COUNTING) throw new BadRequestException('ورقة الجرد ليست في مرحلة العدّ');
      const lineRepo = m.getRepository(StockAuditLine);
      const lines = await lineRepo.find({ where: { sheetId } });
      const byId = new Map(lines.map((l) => [l.id, l]));
      const byProduct = new Map(lines.map((l) => [l.productId, l]));
      const byCode = new Map<string, StockAuditLine>();
      for (const l of lines) {
        if (l.productCode) byCode.set(l.productCode.toLowerCase(), l);
        if (l.barcode) byCode.set(l.barcode.toLowerCase(), l);
      }
      const source = dto.excel ? StockAuditEntrySource.EXCEL : dto.scanned ? StockAuditEntrySource.SCAN : actor.source;
      const touched: StockAuditLine[] = [];
      const recountOnly = lines.some((l) => l.recountOpen);

      for (const e of dto.entries) {
        let line: StockAuditLine | undefined;
        if (e.lineId) {
          line = byId.get(e.lineId);
          if (!line) throw new BadRequestException('أحد السطور لا يتبع ورقة الجرد');
        } else if (e.productId) {
          line = byProduct.get(e.productId);
        } else if (e.code?.trim()) {
          line = byCode.get(e.code.trim().toLowerCase());
        } else {
          throw new BadRequestException('حدد الصنف (السطر أو المنتج أو الكود)');
        }
        // Sent back to recount specific lines: every other line stays as counted (QA A2).
        if (recountOnly && !line?.recountOpen) {
          throw new BadRequestException(
            line
              ? `الورقة مُعادة لإعادة عدّ أصناف محددة فقط — «${line.productName ?? ''}» ليس منها`
              : 'الورقة مُعادة لإعادة عدّ أصناف محددة فقط — لا يمكن إضافة أصناف جديدة',
          );
        }
        if (!line) {
          line = await this.addExtraLine(sheet, e.productId ?? null, e.code?.trim() ?? null, lines.length + 1, m);
          lines.push(line);
          byId.set(line.id, line);
          byProduct.set(line.productId, line);
          if (line.productCode) byCode.set(line.productCode.toLowerCase(), line);
          if (line.barcode) byCode.set(line.barcode.toLowerCase(), line);
        }
        const mode = e.mode ?? StockAuditEntryMode.SET;
        const qty = round3(Number(e.qty));
        const counted = round3(mode === StockAuditEntryMode.ADD ? (line.countedQty ?? 0) + qty : qty);
        if (counted < 0) throw new BadRequestException('الكمية المعدودة لا يمكن أن تكون سالبة');
        await assertWholeQuantities(m, [{ productId: line.productId, quantity: counted, productName: line.productName }]);
        await this.applyCount(sheet, line, counted, actor, m);
        if (e.location !== undefined) line.location = e.location?.trim() || null;
        await lineRepo.save(line);
        await m.getRepository(StockAuditEntry).save(
          m.getRepository(StockAuditEntry).create({
            sheetId,
            lineId: line.id,
            productId: line.productId,
            qty,
            mode,
            resultingQty: counted,
            source,
            userId: actor.userId,
            employeeId: actor.employeeId,
          }),
        );
        touched.push(line);
      }
      await this.recomputeSheet(sheetId, m);
      return {
        saved: touched.length,
        lines: touched.map((l) => ({ id: l.id, productId: l.productId, productName: l.productName, countedQty: l.countedQty, lineStatus: l.lineStatus, isExtra: l.isExtra })),
      };
    });
  }

  /** Reason / note per line (counter while counting, approver while submitted). */
  async saveReasons(sheetId: string, dto: SaveReasonsDto, actor: AuditActor, asApprover: boolean) {
    return this.dataSource.transaction(async (m) => {
      const sheet = await this.lockSheet(sheetId, m);
      if (asApprover) {
        if (!isWithinBranchScope(sheet.branchId, actor.scope)) throw new NotFoundException('ورقة الجرد غير موجودة');
        if (![StockAuditSheetStatus.COUNTING, StockAuditSheetStatus.SUBMITTED].includes(sheet.status)) {
          throw new BadRequestException('ورقة الجرد مغلقة');
        }
      } else {
        await this.assertCounter(sheet, actor, m);
        if (sheet.status !== StockAuditSheetStatus.COUNTING) throw new BadRequestException('ورقة الجرد ليست في مرحلة العدّ');
      }
      const repo = m.getRepository(StockAuditLine);
      const lines = await repo.find({ where: { sheetId, id: In(dto.lines.map((l) => l.lineId)) } });
      if (lines.length !== new Set(dto.lines.map((l) => l.lineId)).size) throw new BadRequestException('أحد السطور لا يتبع ورقة الجرد');
      const byId = new Map(lines.map((l) => [l.id, l]));
      for (const r of dto.lines) {
        const l = byId.get(r.lineId)!;
        if (r.reasonCode !== undefined) l.reasonCode = r.reasonCode ?? null;
        if (r.note !== undefined) l.note = r.note?.trim() || null;
      }
      await repo.save(lines);
      return { saved: lines.length };
    });
  }

  async submit(sheetId: string, dto: SubmitSheetDto, actor: AuditActor) {
    return this.dataSource.transaction(async (m) => {
      const sheet = await this.lockSheet(sheetId, m);
      await this.assertCounter(sheet, actor, m);
      if (sheet.status !== StockAuditSheetStatus.COUNTING) throw new BadRequestException('ورقة الجرد ليست في مرحلة العدّ');
      const repo = m.getRepository(StockAuditLine);
      const lines = await repo.find({ where: { sheetId } });
      const pending = lines.filter((l) => l.countedQty === null || l.lineStatus === StockAuditLineStatus.RECOUNT);
      const uncounted = pending.filter((l) => l.countedQty === null);
      if (uncounted.length && !dto.uncountedAsZero) {
        throw new BadRequestException(
          `لم يُعدّ ${uncounted.length} صنف بعد — أكمل العدّ أو اختر «اعتبار غير المعدود صفراً»`,
        );
      }
      for (const l of pending) {
        if (l.countedQty === null) {
          await this.applyCount(sheet, l, 0, actor, m);
          await repo.save(l);
          await m.getRepository(StockAuditEntry).save(
            m.getRepository(StockAuditEntry).create({
              sheetId, lineId: l.id, productId: l.productId, qty: 0, mode: StockAuditEntryMode.SET, resultingQty: 0,
              source: actor.source, userId: actor.userId, employeeId: actor.employeeId,
            }),
          );
        } else {
          // A line sent back for recount and left as it was keeps its count.
          l.lineStatus = StockAuditLineStatus.COUNTED;
          await repo.save(l);
        }
      }
      // The recount round is over: no line stays singled out.
      const reopened = lines.filter((l) => l.recountOpen);
      if (reopened.length) {
        for (const l of reopened) l.recountOpen = false;
        await repo.save(reopened);
      }
      Object.assign(sheet, {
        status: StockAuditSheetStatus.SUBMITTED,
        submittedAt: new Date(),
        submittedBy: actor.userId,
        submittedByEmployeeId: actor.employeeId,
      });
      await m.getRepository(StockAuditSheet).save(sheet);
      await this.recomputeSheet(sheetId, m);
      await this.rollup(sheet.stockAuditId, m);
      return { id: sheetId };
    });
  }

  // =========================================================
  // REVIEW (approver)
  // =========================================================

  async returnSheet(sheetId: string, dto: ReturnSheetDto, actorId: string | undefined, scope: BranchScope) {
    return this.dataSource.transaction(async (m) => {
      const sheet = await this.lockSheet(sheetId, m);
      if (!isWithinBranchScope(sheet.branchId, scope)) throw new NotFoundException('ورقة الجرد غير موجودة');
      if (sheet.status !== StockAuditSheetStatus.SUBMITTED) throw new BadRequestException('لا يمكن إرجاع إلا ورقة مُسلَّمة');
      // Specific lines → only they can be counted again (the rest is locked);
      // no lines → the whole sheet is open again.
      const repo = m.getRepository(StockAuditLine);
      const all = await repo.find({ where: { sheetId } });
      const chosen = new Set(dto.lineIds ?? []);
      if (all.filter((l) => chosen.has(l.id)).length !== chosen.size) throw new BadRequestException('أحد السطور لا يتبع ورقة الجرد');
      for (const l of all) {
        l.recountOpen = chosen.has(l.id);
        if (l.recountOpen) l.lineStatus = StockAuditLineStatus.RECOUNT;
      }
      await repo.save(all);
      Object.assign(sheet, {
        status: StockAuditSheetStatus.COUNTING,
        returnedAt: new Date(),
        returnedBy: actorId ?? null,
        returnNote: dto.note.trim(),
      });
      await m.getRepository(StockAuditSheet).save(sheet);
      await this.rollup(sheet.stockAuditId, m);
      return { id: sheetId };
    });
  }

  /** Approve = create + post the sheet's adjustment (postable variance lines only). */
  async approve(sheetId: string, dto: ApproveSheetDto, actor: AuditActor) {
    return this.dataSource.transaction(async (m) => {
      const sheet = await this.lockSheet(sheetId, m);
      if (!isWithinBranchScope(sheet.branchId, actor.scope)) throw new NotFoundException('ورقة الجرد غير موجودة');
      if (sheet.status !== StockAuditSheetStatus.SUBMITTED) throw new BadRequestException('لا يمكن اعتماد إلا ورقة مُسلَّمة');
      if (!actor.isSuperAdmin) await this.assertNotCounter(sheet, actor, m);

      const audit = await m.getRepository(StockAudit).findOneOrFail({ where: { id: sheet.stockAuditId } });
      const repo = m.getRepository(StockAuditLine);
      const lines = await repo.find({ where: { sheetId }, order: { lineNumber: 'ASC' } });
      if (lines.some((l) => l.countedQty === null)) throw new BadRequestException('في الورقة أصناف لم تُعدّ');

      const postable = lines.filter((l) => Math.abs(l.varianceQty) > EPS && !l.mtoFlag);
      const missingReason = postable.filter((l) => !l.reasonCode);
      if (missingReason.length) {
        throw new BadRequestException(
          `حدد سبب الفرق لكل صنف به فرق (${missingReason.length}) — مثل: ${missingReason.slice(0, 3).map((l) => l.productName).join('، ')}`,
        );
      }
      const costs = new Map((dto.costs ?? []).map((c) => [c.lineId, round2(c.unitCost)]));
      for (const l of postable) {
        if (costs.has(l.id)) l.unitCost = costs.get(l.id)!;
        if (l.varianceQty > 0 && !(l.unitCost > 0)) {
          throw new BadRequestException(`أدخل تكلفة الوحدة للزيادة في «${l.productName}» (لا يوجد له متوسط تكلفة ولا سعر تكلفة)`);
        }
      }

      let adjustment: InventoryAdjustment | null = null;
      let postingDate: string | null = null;
      let postingNote: string | null = null;
      if (postable.length) {
        const countDate = sheet.countDate ?? today();
        let ctx = await this.openContext(countDate, m);
        postingDate = countDate;
        if (!ctx) {
          postingDate = today();
          ctx = await this.openContext(postingDate, m);
          if (!ctx) throw new BadRequestException('لا توجد فترة محاسبية مفتوحة لتاريخ العدّ ولا لتاريخ اليوم');
          postingNote = `فترة تاريخ العدّ (${countDate}) مغلقة — رُحّلت التسوية بتاريخ ${postingDate}`;
        }
        const adjRepo = m.getRepository(InventoryAdjustment);
        let n = 0;
        const created = await adjRepo.save(
          adjRepo.create({
            adjustmentNumber: null,
            adjustmentDate: postingDate,
            warehouseId: sheet.warehouseId,
            branchId: sheet.branchId,
            fiscalYearId: ctx.fiscalYear.id,
            accountingPeriodId: ctx.period.id,
            status: InventoryAdjustmentStatus.DRAFT,
            totalValue: 0,
            notes: [`جرد ${sheet.sheetNumber} — ${audit.title}`, postingNote, dto.notes].filter(Boolean).join(' — '),
            sourceType: STOCK_AUDIT_SOURCE,
            sourceId: sheet.id,
            sourceNumber: sheet.sheetNumber,
            createdBy: actor.userId,
            items: postable.map((l) => {
              const qty = round3(Math.abs(l.varianceQty));
              const increase = l.varianceQty > 0;
              return m.getRepository(InventoryAdjustmentItem).create({
                lineNumber: ++n,
                productId: l.productId,
                productCode: l.productCode,
                productName: l.productName,
                unitName: l.unitName,
                adjustmentType: increase ? AdjustmentType.INCREASE : AdjustmentType.DECREASE,
                quantity: qty,
                unitCost: l.unitCost,
                lineValue: round2(qty * l.unitCost),
              });
            }),
          }),
        );
        const settings = await m.getRepository(AccountingSetting).findOne({ where: {} });
        adjustment = await this.posting.postWithin(created.id, m, actor.userId ?? undefined, null, {
          shortageAccountId: settings?.stockAuditShortageAccountId ?? undefined,
          surplusAccountId: settings?.stockAuditSurplusAccountId ?? undefined,
        });
        // A shortage leaves at the live average — carry the posted value back to the line.
        const posted = new Map(adjustment.items.map((i) => [i.productId, i]));
        for (const l of postable) {
          const it = posted.get(l.productId);
          if (!it) continue;
          l.unitCost = round2(it.unitCost);
          l.varianceValue = round2((l.varianceQty > 0 ? 1 : -1) * it.lineValue);
        }
      }
      await repo.save(lines);

      Object.assign(sheet, {
        status: StockAuditSheetStatus.APPROVED,
        approvedAt: new Date(),
        approvedBy: actor.userId,
        inventoryAdjustmentId: adjustment?.id ?? null,
        adjustmentNumber: adjustment?.adjustmentNumber ?? null,
        postingDate,
        postingNote,
      });
      await m.getRepository(StockAuditSheet).save(sheet);
      await this.recomputeSheet(sheetId, m);
      await this.rollup(sheet.stockAuditId, m);
      return { id: sheetId, inventoryAdjustmentId: sheet.inventoryAdjustmentId, adjustmentNumber: sheet.adjustmentNumber };
    });
  }

  async reverse(sheetId: string, dto: ReverseSheetDto, actorId: string | undefined, scope: BranchScope) {
    return this.dataSource.transaction(async (m) => {
      const sheet = await this.lockSheet(sheetId, m);
      if (!isWithinBranchScope(sheet.branchId, scope)) throw new NotFoundException('ورقة الجرد غير موجودة');
      if (sheet.status === StockAuditSheetStatus.REVERSED) throw new ConflictException('ورقة الجرد معكوسة بالفعل');
      if (sheet.status !== StockAuditSheetStatus.APPROVED) throw new BadRequestException('لا يمكن عكس إلا ورقة معتمدة');
      if (sheet.inventoryAdjustmentId) {
        const date = dto.reversalDate.slice(0, 10);
        const ctx = await this.openContext(date, m);
        if (!ctx) throw new BadRequestException('لا توجد فترة محاسبية مفتوحة تشمل تاريخ العكس');
        await this.posting.reverseWithin(
          sheet.inventoryAdjustmentId,
          { reason: `${dto.reason} (عكس جرد ${sheet.sheetNumber})`, reversalDate: date, accountingPeriodId: ctx.period.id },
          m,
          actorId,
          null,
        );
      }
      Object.assign(sheet, {
        status: StockAuditSheetStatus.REVERSED,
        reversedAt: new Date(),
        reversedBy: actorId ?? null,
        reversalReason: dto.reason,
      });
      await m.getRepository(StockAuditSheet).save(sheet);
      await this.rollup(sheet.stockAuditId, m);
      return { id: sheetId };
    });
  }

  // =========================================================
  // INTERNALS
  // =========================================================

  /** Record a counted quantity against the live shelf quantity (regular + made-to-order). */
  private async applyCount(sheet: StockAuditSheet, line: StockAuditLine, counted: number, actor: AuditActor, m: EntityManager) {
    const [live] = (await m.query(
      'SELECT quantity, mto_quantity, avg_cost FROM warehouse_stock WHERE warehouse_id = ? AND product_id = ? AND deleted_at IS NULL LIMIT 1',
      [sheet.warehouseId, line.productId],
    )) as { quantity: string; mto_quantity: string; avg_cost: string }[];
    const qty = Number(live?.quantity ?? 0);
    const mto = Number(live?.mto_quantity ?? 0);
    const avg = Number(live?.avg_cost ?? 0);
    const expected = round3(qty + mto);
    if (avg > 0) line.unitCost = round2(avg);
    line.expectedQty = expected;
    line.countedQty = counted;
    line.varianceQty = round3(counted - expected);
    line.varianceValue = round2(line.varianceQty * line.unitCost);
    line.mtoFlag = Math.abs(line.varianceQty) > EPS && (mto > EPS || line.snapshotMtoQty > EPS);
    line.lineStatus = StockAuditLineStatus.COUNTED;
    line.lastCountedAt = new Date();
    line.lastCountedBy = actor.userId;
    line.lastCountedByEmployeeId = actor.employeeId;
    if (Math.abs(line.varianceQty) <= EPS) line.reasonCode = null;
  }

  /**
   * Stock that moved in / out of the warehouse after each line was last counted.
   * Not part of the variance (that is measured at count time) — shown to the
   * approver to spot movements recorded late (e.g. goods left before the count
   * but were invoiced after it). Both sides use the DB clock (created_at).
   */
  private async movementsAfterCount(sheet: StockAuditSheet): Promise<Map<string, { in: number; out: number }>> {
    const rows: { line_id: string; qin: string; qout: string }[] = await this.dataSource.query(
      `SELECT l.id AS line_id,
              SUM(CASE WHEN m.direction = 'in' THEN m.quantity ELSE 0 END) AS qin,
              SUM(CASE WHEN m.direction = 'out' THEN m.quantity ELSE 0 END) AS qout
         FROM stock_audit_lines l
         JOIN (SELECT line_id, MAX(created_at) AS at FROM stock_audit_entries WHERE sheet_id = ? AND deleted_at IS NULL GROUP BY line_id) e
           ON e.line_id = l.id
         JOIN stock_movements m
           ON m.warehouse_id = ? AND m.product_id = l.product_id AND m.created_at > e.at AND m.deleted_at IS NULL
        WHERE l.sheet_id = ? AND l.deleted_at IS NULL
        GROUP BY l.id`,
      [sheet.id, sheet.warehouseId, sheet.id],
    );
    return new Map(rows.map((r) => [r.line_id, { in: round3(Number(r.qin) || 0), out: round3(Number(r.qout) || 0) }]));
  }

  /** A product found on the shelf but not in the snapshot. */
  private async addExtraLine(sheet: StockAuditSheet, productId: string | null, code: string | null, lineNumber: number, m: EntityManager) {
    const qb = m.getRepository(Product).createQueryBuilder('p').leftJoinAndSelect('p.unit', 'u').leftJoinAndSelect('p.category', 'c');
    if (productId) qb.where('p.id = :id', { id: productId });
    else qb.where('(p.code = :code OR p.barcode = :code)', { code });
    const product = await qb.getOne();
    if (!product) throw new BadRequestException(`لا يوجد صنف بالكود «${code ?? ''}»`);
    if (product.productType === ProductType.SERVICE || !product.trackInventory) {
      throw new BadRequestException(`الصنف «${product.name}» لا يُتابع في المخزون`);
    }
    const [live] = (await m.query(
      'SELECT quantity, mto_quantity, reserved_quantity, avg_cost FROM warehouse_stock WHERE warehouse_id = ? AND product_id = ? AND deleted_at IS NULL LIMIT 1',
      [sheet.warehouseId, product.id],
    )) as { quantity: string; mto_quantity: string; reserved_quantity: string; avg_cost: string }[];
    const repo = m.getRepository(StockAuditLine);
    return repo.save(
      repo.create({
        sheetId: sheet.id,
        lineNumber,
        productId: product.id,
        productCode: product.code,
        barcode: product.barcode,
        productName: product.name,
        unitName: product.unit?.name ?? null,
        categoryName: product.category?.name ?? null,
        isExtra: true,
        snapshotQty: round3(Number(live?.quantity ?? 0)),
        snapshotMtoQty: round3(Number(live?.mto_quantity ?? 0)),
        snapshotReservedQty: round3(Number(live?.reserved_quantity ?? 0)),
        unitCost: Number(live?.avg_cost) > 0 ? round2(Number(live!.avg_cost)) : round2(Number(product.costPrice) || 0),
        lineStatus: StockAuditLineStatus.PENDING,
      }),
    );
  }

  /** Sheet totals from its lines. Shortage / surplus cover postable lines only (made-to-order flagged apart). */
  private async recomputeSheet(sheetId: string, m: EntityManager) {
    const lines = await m.getRepository(StockAuditLine).find({ where: { sheetId } });
    const t = { linesCount: lines.length, countedLines: 0, varianceLines: 0, flaggedLines: 0, shortageQty: 0, shortageValue: 0, surplusQty: 0, surplusValue: 0, netValue: 0 };
    for (const l of lines) {
      if (l.countedQty !== null && l.lineStatus !== StockAuditLineStatus.RECOUNT) t.countedLines++;
      if (Math.abs(l.varianceQty) <= EPS || l.countedQty === null) continue;
      t.varianceLines++;
      if (l.mtoFlag) {
        t.flaggedLines++;
        continue;
      }
      if (l.varianceQty < 0) {
        t.shortageQty += -l.varianceQty;
        t.shortageValue += -l.varianceValue;
      } else {
        t.surplusQty += l.varianceQty;
        t.surplusValue += l.varianceValue;
      }
    }
    t.shortageQty = round3(t.shortageQty);
    t.surplusQty = round3(t.surplusQty);
    t.shortageValue = round2(t.shortageValue);
    t.surplusValue = round2(t.surplusValue);
    t.netValue = round2(t.surplusValue - t.shortageValue);
    await m.getRepository(StockAuditSheet).update(sheetId, t);
  }

  /** Branch-part and audit totals + statuses from their sheets. */
  private async rollup(auditId: string, m: EntityManager) {
    const sheets = await m.getRepository(StockAuditSheet).find({ where: { stockAuditId: auditId } });
    const parts = await m.getRepository(StockAuditBranch).find({ where: { stockAuditId: auditId } });
    const sum = (list: StockAuditSheet[]) => {
      const live = list.filter((s) => s.status !== StockAuditSheetStatus.CANCELLED);
      const counted = live.filter((s) => s.status !== StockAuditSheetStatus.REVERSED && s.status !== StockAuditSheetStatus.PENDING);
      const r = {
        sheetsCount: live.length,
        approvedSheets: live.filter((s) => s.status === StockAuditSheetStatus.APPROVED).length,
        shortageQty: round3(counted.reduce((a, s) => a + s.shortageQty, 0)),
        shortageValue: round2(counted.reduce((a, s) => a + s.shortageValue, 0)),
        surplusQty: round3(counted.reduce((a, s) => a + s.surplusQty, 0)),
        surplusValue: round2(counted.reduce((a, s) => a + s.surplusValue, 0)),
        netValue: 0,
      };
      r.netValue = round2(r.surplusValue - r.shortageValue);
      const open = live.filter((s) => OPEN_SHEET_STATUSES.includes(s.status));
      const status = !live.length
        ? 'cancelled'
        : !open.length
          ? 'completed'
          : live.some((s) => s.status !== StockAuditSheetStatus.PENDING)
            ? 'in_progress'
            : 'pending';
      return { ...r, status };
    };
    for (const p of parts) {
      const { status, ...r } = sum(sheets.filter((s) => s.auditBranchId === p.id));
      await m.getRepository(StockAuditBranch).update(p.id, { ...r, status });
    }
    const audit = await m.getRepository(StockAudit).findOneOrFail({ where: { id: auditId } });
    const { status, ...r } = sum(sheets);
    const patch: Partial<StockAudit> = { ...r };
    if (audit.status !== StockAuditStatus.CANCELLED) {
      if (status === 'completed') {
        patch.status = StockAuditStatus.COMPLETED;
        patch.completedAt = audit.completedAt ?? new Date();
      } else if (status === 'cancelled') {
        patch.status = sheets.length ? StockAuditStatus.CANCELLED : audit.status;
      } else if (status === 'in_progress') {
        patch.status = StockAuditStatus.IN_PROGRESS;
        patch.completedAt = null;
      } else {
        patch.status = audit.status === StockAuditStatus.DRAFT ? StockAuditStatus.DRAFT : StockAuditStatus.IN_PROGRESS;
      }
    }
    await m.getRepository(StockAudit).update(auditId, patch);
  }

  private async addSheets(audit: StockAudit, warehouses: (Warehouse & { branchName: string | null })[], freeze: boolean, actorId: string | undefined, m: EntityManager) {
    const partRepo = m.getRepository(StockAuditBranch);
    const sheetRepo = m.getRepository(StockAuditSheet);
    const parts = await partRepo.find({ where: { stockAuditId: audit.id } });
    let n = await sheetRepo.count({ where: { stockAuditId: audit.id }, withDeleted: true });
    for (const w of warehouses) {
      let part = parts.find((p) => (p.branchId ?? null) === (w.branchId ?? null));
      if (!part) {
        part = await partRepo.save(partRepo.create({ stockAuditId: audit.id, branchId: w.branchId ?? null, branchName: w.branchName ?? null, status: 'pending' }));
        parts.push(part);
      }
      await sheetRepo.save(
        sheetRepo.create({
          stockAuditId: audit.id,
          auditBranchId: part.id,
          branchId: w.branchId ?? null,
          warehouseId: w.id,
          warehouseName: w.name,
          sheetNumber: `${audit.auditNumber}-${String(++n).padStart(2, '0')}`,
          status: StockAuditSheetStatus.PENDING,
          freezeStock: freeze,
          createdBy: actorId ?? null,
        }),
      );
    }
  }

  private async loadWarehouses(ids: string[], scope: BranchScope, m: EntityManager) {
    const unique = [...new Set(ids)];
    const rows = await m.getRepository(Warehouse).find({ where: { id: In(unique) }, relations: { branch: true } });
    if (rows.length !== unique.length) throw new BadRequestException('أحد المخازن غير موجود');
    for (const w of rows) {
      if (!w.isActive) throw new BadRequestException(`المخزن «${w.name}» غير نشط`);
      if (!isWithinBranchScope(w.branchId, scope)) throw new BadRequestException(`المخزن «${w.name}» خارج فروعك`);
    }
    return rows.map((w) => Object.assign(w, { branchName: w.branch?.name ?? null }));
  }

  /** D-edge: a warehouse can be in only one open sheet (across audits). */
  private async assertNoOpenSheet(warehouseIds: string[], m: EntityManager) {
    if (!warehouseIds.length) return;
    const open = await m.getRepository(StockAuditSheet).find({ where: { warehouseId: In(warehouseIds), status: In(OPEN_SHEET_STATUSES) } });
    if (open.length) {
      throw new BadRequestException(`المخزن «${open[0].warehouseName}» في ورقة جرد مفتوحة (${open[0].sheetNumber}) — أغلقها أولاً`);
    }
  }

  private async replaceAssignees(sheetId: string, employeeIds: string[], actorId: string | undefined, m: EntityManager): Promise<string[]> {
    const repo = m.getRepository(StockAuditAssignee);
    const before = new Set((await repo.find({ where: { sheetId } })).map((a) => a.employeeId));
    await repo.delete({ sheetId });
    const unique = [...new Set(employeeIds)];
    if (unique.length) await repo.save(unique.map((employeeId) => repo.create({ sheetId, employeeId, assignedBy: actorId ?? null })));
    /** Newly assigned — they get the «تكليف بالجرد» notification. */
    return unique.filter((id) => !before.has(id));
  }

  /** Assignees must be active and work in the sheet's branch (no branches = all). */
  private async assertEmployeesFit(employeeIds: string[], branchId: string | null, m: EntityManager) {
    const unique = [...new Set(employeeIds)];
    if (!unique.length) return;
    const rows = await m.getRepository(Employee).find({ where: { id: In(unique) }, relations: { branches: true } });
    if (rows.length !== unique.length) throw new BadRequestException('أحد الموظفين غير موجود');
    for (const e of rows) {
      if (!e.isActive) throw new BadRequestException(`الموظف «${e.name}» غير نشط`);
      if (branchId && e.branches?.length && !e.branches.some((b) => b.id === branchId)) {
        throw new BadRequestException(`الموظف «${e.name}» لا يعمل في فرع هذه الورقة`);
      }
    }
  }

  private async isCounter(sheet: StockAuditSheet, part: StockAuditBranch, actor: AuditActor, m: EntityManager = this.dataSource.manager) {
    if (!actor.employeeId) return false;
    if (part.supervisorEmployeeId === actor.employeeId) return true;
    return !!(await m.getRepository(StockAuditAssignee).findOne({ where: { sheetId: sheet.id, employeeId: actor.employeeId } }));
  }

  /** Counting needs: an assignee / supervisor, or (ERP) `manage` within the branch scope. */
  private async assertCounter(sheet: StockAuditSheet, actor: AuditActor, m: EntityManager) {
    const part = await m.getRepository(StockAuditBranch).findOneOrFail({ where: { id: sheet.auditBranchId } });
    if (await this.isCounter(sheet, part, actor, m)) return;
    if (actor.canManage && isWithinBranchScope(sheet.branchId, actor.scope)) return;
    throw new ForbiddenException('ورقة الجرد ليست مُسندة إليك');
  }

  /** «من عدّ لا يعتمد» — the approver must not have entered counts on the sheet. */
  private async assertNotCounter(sheet: StockAuditSheet, actor: AuditActor, m: EntityManager) {
    if (!actor.userId) return;
    const employee = actor.employeeId ? null : await m.getRepository(Employee).findOne({ where: { userId: actor.userId } });
    const empId = actor.employeeId ?? employee?.id ?? null;
    const qb = m
      .getRepository(StockAuditEntry)
      .createQueryBuilder('e')
      .where('e.sheetId = :id', { id: sheet.id })
      .andWhere(empId ? '(e.userId = :u OR e.employeeId = :emp)' : 'e.userId = :u', { u: actor.userId, emp: empId });
    if ((await qb.getCount()) > 0 || sheet.submittedBy === actor.userId || (empId && sheet.submittedByEmployeeId === empId)) {
      throw new ForbiddenException('لا يمكن اعتماد ورقة جرد شاركت في عدّها — يعتمدها مستخدم آخر');
    }
  }

  private isHighlighted(l: StockAuditLine): boolean {
    if (l.countedQty === null || Math.abs(l.varianceQty) <= EPS) return false;
    const base = Math.abs(l.expectedQty ?? 0);
    return Math.abs(l.varianceValue) > HIGHLIGHT_VARIANCE_VALUE || base <= EPS || Math.abs(l.varianceQty) / base > HIGHLIGHT_VARIANCE_PCT;
  }

  private stripValues<T extends object>(s: T): T {
    const copy = { ...s } as Record<string, unknown>;
    for (const k of ['shortageQty', 'shortageValue', 'surplusQty', 'surplusValue', 'netValue', 'varianceLines', 'flaggedLines']) copy[k] = null;
    return copy as T;
  }

  private async categorySubtree(roots: string[], m: EntityManager): Promise<string[]> {
    const all: { id: string; parent_id: string | null }[] = await m.query('SELECT id, parent_id FROM product_categories WHERE deleted_at IS NULL');
    const children = new Map<string, string[]>();
    for (const c of all) if (c.parent_id) children.set(c.parent_id, [...(children.get(c.parent_id) ?? []), c.id]);
    const out = new Set<string>();
    const stack = [...roots];
    while (stack.length) {
      const id = stack.pop()!;
      if (out.has(id)) continue;
      out.add(id);
      stack.push(...(children.get(id) ?? []));
    }
    return [...out];
  }

  private async openContext(date: string, m: EntityManager): Promise<{ fiscalYear: FiscalYear; period: AccountingPeriod } | null> {
    const period = await m
      .getRepository(AccountingPeriod)
      .createQueryBuilder('p')
      .where('p.startDate <= :d AND p.endDate >= :d', { d: date })
      .andWhere('p.isClosed = false')
      .getOne();
    if (!period) return null;
    const fiscalYear = await m.getRepository(FiscalYear).findOne({ where: { id: period.fiscalYearId } });
    if (!fiscalYear || fiscalYear.isClosed) return null;
    return { fiscalYear, period };
  }

  private async lockAudit(id: string, scope: BranchScope, m: EntityManager): Promise<StockAudit> {
    const audit = await m.getRepository(StockAudit).findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
    if (!audit) throw new NotFoundException('الجرد غير موجود');
    if (scope !== null) {
      const parts = await m.getRepository(StockAuditBranch).find({ where: { stockAuditId: id } });
      if (parts.length && !parts.some((p) => isWithinBranchScope(p.branchId, scope))) throw new NotFoundException('الجرد غير موجود');
    }
    return audit;
  }

  private assertAuditOpen(audit: StockAudit) {
    if (audit.status === StockAuditStatus.CANCELLED) throw new BadRequestException('الجرد ملغى');
    if (audit.status === StockAuditStatus.COMPLETED) throw new BadRequestException('الجرد مكتمل');
  }

  private async lockSheet(id: string, m: EntityManager): Promise<StockAuditSheet> {
    const sheet = await m.getRepository(StockAuditSheet).findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
    if (!sheet) throw new NotFoundException('ورقة الجرد غير موجودة');
    return sheet;
  }

  /** The employee linked to an ERP user (if any). */
  async employeeOfUser(userId: string | undefined | null): Promise<string | null> {
    if (!userId) return null;
    const e = await this.dataSource.getRepository(Employee).findOne({ where: { userId, deletedAt: IsNull() }, select: { id: true } });
    return e?.id ?? null;
  }

  private async names(kind: 'users' | 'employees', ids: (string | null | undefined)[]): Promise<Map<string, string>> {
    const unique = [...new Set(ids.filter((v): v is string => !!v))];
    if (!unique.length) return new Map();
    if (kind === 'users') {
      const rows = await this.dataSource.getRepository(User).find({ where: { id: In(unique) }, withDeleted: true });
      return new Map(rows.map((u) => [u.id, u.fullName]));
    }
    const rows = await this.dataSource.getRepository(Employee).find({ where: { id: In(unique) }, withDeleted: true, select: { id: true, name: true } });
    return new Map(rows.map((e) => [e.id, e.name]));
  }
}
