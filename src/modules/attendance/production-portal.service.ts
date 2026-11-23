import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Brackets, DataSource, In } from 'typeorm';
import { Employee } from '../employee/entities/employee.entity';
import { Warehouse } from '../warehouse/entities/warehouse.entity';
import { ManufacturingOrder } from '../manufacturing/entities/manufacturing-order.entity';
import { ManufacturingOrderStage } from '../manufacturing/entities/manufacturing-order-stage.entity';
import { ManufacturingStage } from '../manufacturing/entities/manufacturing-stage.entity';
import { ManufacturingOrderStatus } from '../manufacturing/enums/manufacturing.enum';
import { ManufacturingStageService } from '../manufacturing/manufacturing-stage.service';
import { ManufacturingProductionService } from '../manufacturing/manufacturing-production.service';
import { PortalService } from './portal.service';
import { cairoToday } from './attendance-time.util';
import { AppFeature, appFeaturesOf } from './attendance.enum';

const PAGE = 20;
const OPEN = [ManufacturingOrderStatus.NEW, ManufacturingOrderStatus.IN_PROGRESS];

export interface ProductionListQuery {
  search?: string;
  page?: number;
  /** open (default) · new · in_progress · produced */
  status?: string;
  /** all (default) · internal · factory */
  kind?: string;
  stageId?: string;
  late?: boolean;
}

/**
 * «أوامر التصنيع» in the employee portal — the operations supervisor follows every
 * manufacturing order of his branches (all branches with `production_all`): in-house
 * ones he starts and moves through their stages (start / finish with the worker +
 * rate / undo); external-factory ones are read only. Delivery dates only with
 * `production_dates`. Producing (stock + entries) stays in the ERP. No costs shown.
 */
@Injectable()
export class ProductionPortalService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly portal: PortalService,
    private readonly stages: ManufacturingStageService,
    private readonly production: ManufacturingProductionService,
  ) {}

  /** The employee's branches (null = all), the branch scope of every call. */
  private async scope(e: Employee): Promise<string[] | null> {
    if (appFeaturesOf(e).includes(AppFeature.PRODUCTION_ALL)) return null;
    return this.portal.branchIdsOf(e.id);
  }
  private showDates(e: Employee): boolean {
    return appFeaturesOf(e).includes(AppFeature.PRODUCTION_DATES);
  }
  /** Who moved it: the linked ERP user when there is one, plus the employee's name. */
  private actor(e: Employee): { actorId: string | undefined; label: string } {
    return { actorId: e.userId ?? undefined, label: `${e.name} (بوابة الموظف)` };
  }

  async list(e: Employee, q: ProductionListQuery) {
    const branches = await this.scope(e);
    const page = q.page ?? 1;
    const today = cairoToday();
    const dates = this.showDates(e);
    const kindWhere = q.kind === 'internal' ? 'mo.factorySupplierId IS NULL' : q.kind === 'factory' ? 'mo.factorySupplierId IS NOT NULL' : '1 = 1';
    const qb = this.dataSource.getRepository(ManufacturingOrder).createQueryBuilder('mo').where(kindWhere);
    if (branches) qb.andWhere('mo.branchId IN (:...b)', { b: branches });
    const status = q.status ?? 'open';
    if (status === 'open') qb.andWhere('mo.status IN (:...open)', { open: OPEN });
    else if (status === 'produced') qb.andWhere('mo.status IN (:...p)', { p: [ManufacturingOrderStatus.PRODUCED, ManufacturingOrderStatus.DONE] });
    else qb.andWhere('mo.status = :st', { st: status });
    if (q.stageId) qb.andWhere('mo.currentStageId = :cs', { cs: q.stageId });
    if (q.late && dates) qb.andWhere('mo.deliveryDate < :today', { today }).andWhere('mo.status IN (:...lo)', { lo: OPEN });
    if (q.search?.trim()) {
      const s = `%${q.search.trim()}%`;
      qb.andWhere(new Brackets((w) => w.where('mo.orderNumber LIKE :s', { s }).orWhere('mo.productName LIKE :s', { s }).orWhere('mo.customerName LIKE :s', { s })));
    }
    if (dates) qb.orderBy('mo.deliveryDate IS NULL', 'ASC').addOrderBy('mo.deliveryDate', 'ASC').addOrderBy('mo.createdAt', 'DESC');
    else qb.orderBy('mo.createdAt', 'DESC');
    qb.skip((page - 1) * PAGE).take(PAGE);
    const [rows, total] = await qb.getManyAndCount();

    // counts for the filter chips (same branches)
    const counts = async (extra: (b: ReturnType<typeof base>) => void) => {
      const b = base();
      extra(b);
      return b.getCount();
    };
    const base = () => {
      const b = this.dataSource.getRepository(ManufacturingOrder).createQueryBuilder('mo').where(kindWhere);
      if (branches) b.andWhere('mo.branchId IN (:...b)', { b: branches });
      return b;
    };
    const [open, inProgress, late] = await Promise.all([
      counts((b) => b.andWhere('mo.status IN (:...open)', { open: OPEN })),
      counts((b) => b.andWhere('mo.status = :st', { st: ManufacturingOrderStatus.IN_PROGRESS })),
      dates ? counts((b) => b.andWhere('mo.status IN (:...open)', { open: OPEN }).andWhere('mo.deliveryDate < :today', { today })) : Promise.resolve(0),
    ]);

    return {
      items: rows.map((o) => ({
        id: o.id,
        orderNumber: o.orderNumber,
        status: o.status,
        productName: o.productName,
        customerName: o.customerName,
        quantity: Number(o.quantity),
        orderDate: o.orderDate,
        deliveryDate: dates ? o.deliveryDate : null,
        isLate: dates && !!o.deliveryDate && o.deliveryDate < today && OPEN.includes(o.status),
        isExternal: !!o.factorySupplierId,
        factoryName: o.factorySupplierName ?? null,
        currentStageName: o.currentStageName,
        currentStageStatus: o.currentStageStatus,
        stagesDone: o.stagesDone,
        stagesTotal: o.stagesTotal,
      })),
      total,
      hasMore: page * PAGE < total,
      counts: { open, inProgress, late },
      showDates: dates,
    };
  }

  private async load(e: Employee, id: string): Promise<ManufacturingOrder> {
    const branches = await this.scope(e);
    const o = await this.dataSource.getRepository(ManufacturingOrder).findOne({ where: { id }, relations: { components: true } });
    if (!o || (branches && !branches.includes(o.branchId ?? ''))) throw new NotFoundException('لم يتم العثور على أمر التصنيع');
    return o;
  }

  async detail(e: Employee, id: string) {
    const o = await this.load(e, id);
    const today = cairoToday();
    const dates = this.showDates(e);
    const external = !!o.factorySupplierId;
    const stages = external ? [] : await this.stages.listForOrder(o.id);
    const whIds = [...new Set((o.components ?? []).map((c) => c.reservedWarehouseId ?? c.warehouseId).filter((v): v is string => !!v))];
    const warehouses = new Map(
      (whIds.length ? await this.dataSource.getRepository(Warehouse).find({ where: { id: In(whIds) }, select: { id: true, name: true } }) : []).map((w) => [w.id, w.name]),
    );
    return {
      id: o.id,
      orderNumber: o.orderNumber,
      status: o.status,
      productName: o.productName,
      customerName: o.customerName,
      quantity: Number(o.quantity),
      orderDate: o.orderDate,
      deliveryDate: dates ? o.deliveryDate : null,
      isLate: dates && !!o.deliveryDate && o.deliveryDate < today && OPEN.includes(o.status),
      showDates: dates,
      isExternal: external,
      factoryName: o.factorySupplierName ?? null,
      invoiceNumber: o.sourceNumber,
      dimensions: o.dimensions,
      color: o.color,
      material: o.material,
      specifications: o.specifications,
      notes: o.notes,
      stagesStrictOrder: o.stagesStrictOrder,
      // External-factory orders are read only here (starting one books the factory's fee).
      canMove: !external && OPEN.includes(o.status),
      canStart: !external && o.status === ManufacturingOrderStatus.NEW,
      // Where each material is held for the order (reserved at «بدء التنفيذ», issued at production).
      components: (o.components ?? []).map((c) => {
        const wid = c.reservedWarehouseId ?? c.warehouseId;
        return { name: c.componentProductName, quantity: Number(c.quantity), reservedQuantity: Number(c.reservedQuantity) || 0, warehouseName: wid ? (warehouses.get(wid) ?? null) : null };
      }),
      stages: stages.map((s) => ({
        id: s.id,
        stageName: s.stageName,
        sequence: s.sequence,
        status: s.status,
        expectedDays: s.expectedDays,
        startedAt: s.startedAt,
        startedByName: s.startedByName,
        completedAt: s.completedAt,
        completedByName: s.completedByName,
        notes: s.notes,
        employeeId: s.employeeId,
        employeeName: s.employeeName,
        unitWage: s.unitWage === null ? null : Number(s.unitWage),
        wageAmount: Number(s.wageAmount) || 0,
        wageBooked: !!s.wageJournalEntryId,
        workers: s.workers,
      })),
    };
  }

  /** Stage list for the filter + the workers (active employees of my branches) for «إنهاء». */
  async options(e: Employee) {
    const branches = await this.scope(e);
    const stages = await this.dataSource.getRepository(ManufacturingStage).find({ where: { isActive: true }, order: { sortOrder: 'ASC', name: 'ASC' } });
    const qb = this.dataSource.getRepository(Employee).createQueryBuilder('e').where('e.isActive = 1');
    if (branches) qb.andWhere('e.id IN (SELECT eb.employee_id FROM employee_branches eb WHERE eb.branch_id IN (:...b))', { b: branches });
    const workers = await qb.select(['e.id', 'e.code', 'e.name', 'e.jobTitle']).orderBy('e.name', 'ASC').getMany();
    return {
      stages: stages.map((s) => ({ id: s.id, name: s.name })),
      workers: workers.map((w) => ({ id: w.id, name: w.name, code: w.code, jobTitle: w.jobTitle ?? null })),
    };
  }

  async startOrder(e: Employee, id: string) {
    const o = await this.load(e, id);
    if (o.factorySupplierId) throw new BadRequestException('أمر المصنع الخارجي بيتبدأ من السيستم');
    const { actorId } = this.actor(e);
    await this.production.start(o.id, actorId, await this.scope(e));
    return this.detail(e, id);
  }

  async move(
    e: Employee,
    id: string,
    stageRowId: string,
    action: 'start' | 'complete' | 'undo',
    body: { notes?: string | null; employeeId?: string | null; unitWage?: number | null; workers?: { employeeId: string; unitWage: number }[] },
  ) {
    const o = await this.load(e, id);
    if (o.factorySupplierId) throw new BadRequestException('مراحل التصنيع للتصنيع الداخلي فقط — الأمر لدى مصنع خارجي');
    const { actorId, label } = this.actor(e);
    const scope = await this.scope(e);
    if (action === 'complete') {
      const ids = [...new Set([...(body.workers ?? []).map((w) => w.employeeId), ...(body.employeeId ? [body.employeeId] : [])])];
      if (ids.length && (await this.dataSource.getRepository(Employee).count({ where: { id: In(ids) } })) !== ids.length) {
        throw new BadRequestException('العامل غير موجود');
      }
    }
    await this.stages.moveFromPortal(o.id, stageRowId, action, body.notes, actorId, label, scope, action === 'complete' ? { employeeId: body.employeeId, unitWage: body.unitWage, workers: body.workers } : {});
    return this.detail(e, id);
  }
}
