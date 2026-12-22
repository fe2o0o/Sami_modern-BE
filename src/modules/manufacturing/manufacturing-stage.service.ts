import { CostCenter } from '../cost-center/entities/cost-center.entity';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import { BranchScope, isWithinBranchScope } from '../../common/utils/branch-scope.util';
import { ManufacturingStage } from './entities/manufacturing-stage.entity';
import { ManufacturingOrderStage, OrderStageStatus } from './entities/manufacturing-order-stage.entity';
import { ManufacturingOrderStageWorker } from './entities/manufacturing-order-stage-worker.entity';
import { ManufacturingOrder } from './entities/manufacturing-order.entity';
import { ManufacturingOrderStatus } from './enums/manufacturing.enum';
import { ProductStage } from '../product/entities/product-stage.entity';
import { Product } from '../product/entities/product.entity';
import { User } from '../user/entities/user.entity';
import { CreateManufacturingStageDto, StageRouteLineDto, UpdateManufacturingStageDto } from './dto/manufacturing-stage.dto';
import { Employee } from '../employee/entities/employee.entity';
import { AccountingSetting } from '../accounting-setting/entities/accounting-setting.entity';
import { AccountingPeriod } from '../accounting-period/entities/accounting-period.entity';
import { FiscalYear } from '../fiscal-year/entities/fiscal-year.entity';
import { JournalEntryService } from '../journal-entry/journal-entry.service';
import { JournalEntry } from '../journal-entry/entities/journal-entry.entity';
import { JournalSourceType } from '../journal-entry/enums/journal-entry.enum';
import { applyEffectiveAccounts, missingAccountMessage } from '../product/product-accounts';
import { businessToday } from '../../common/utils/business-date.util';
import { buildReversalLines } from '../journal-entry/journal-entry.rules';

const round2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;

/** A stage worker as entered: the employee + his rate per unit. */
export interface StageWorkerInput {
  employeeId: string;
  unitWage: number;
}
/** What «إنهاء» / the editor may send about who did the stage. */
export interface StageWageInput {
  /** Legacy single worker. */
  employeeId?: string | null;
  unitWage?: number | null;
  /** Several workers, each with his rate (the stage rate = their sum). */
  workers?: StageWorkerInput[];
}

/** Orders whose product can still move through its stages. */
const PROGRESS_STATUSES = [ManufacturingOrderStatus.NEW, ManufacturingOrderStatus.IN_PROGRESS];

/**
 * Production stages (internal manufacturing): the master list, each product's
 * route, and the PRODUCT's progress on an order — separate from the order status.
 * Only internal orders (no factory supplier) carry stages.
 */
@Injectable()
export class ManufacturingStageService {
  constructor(
    @InjectRepository(ManufacturingStage)
    private readonly stageRepository: Repository<ManufacturingStage>,
    private readonly dataSource: DataSource,
    private readonly journals: JournalEntryService,
  ) {}

  // =========================================================
  // MASTER LIST
  // =========================================================
  findAll(includeInactive = true): Promise<ManufacturingStage[]> {
    return this.stageRepository.find({
      where: includeInactive ? {} : { isActive: true },
      order: { sortOrder: 'ASC', name: 'ASC' },
    });
  }

  async create(dto: CreateManufacturingStageDto): Promise<ManufacturingStage> {
    await this.assertUniqueName(dto.name);
    const next = dto.sortOrder ?? ((await this.stageRepository.maximum('sortOrder')) ?? 0) + 1;
    return this.stageRepository.save(
      this.stageRepository.create({ ...dto, nameEn: dto.nameEn ?? null, defaultDays: dto.defaultDays ?? null, defaultUnitWage: dto.defaultUnitWage ?? null, sortOrder: next, isActive: dto.isActive ?? true }),
    );
  }

  async update(id: string, dto: UpdateManufacturingStageDto): Promise<ManufacturingStage> {
    const stage = await this.stageRepository.findOne({ where: { id } });
    if (!stage) throw new NotFoundException('مرحلة التصنيع غير موجودة');
    if (dto.name && dto.name !== stage.name) await this.assertUniqueName(dto.name, id);
    Object.assign(stage, dto);
    return this.stageRepository.save(stage);
  }

  /** Refused while a product route or an open order still uses it (deactivate instead). */
  async remove(id: string): Promise<void> {
    const stage = await this.stageRepository.findOne({ where: { id } });
    if (!stage) throw new NotFoundException('مرحلة التصنيع غير موجودة');
    const onProducts = await this.dataSource.getRepository(ProductStage).count({ where: { stageId: id } });
    if (onProducts) throw new BadRequestException(`المرحلة مستخدمة في مسار ${onProducts} منتج — أزلها منها أو اجعلها غير نشطة`);
    const onOrders = await this.dataSource.getRepository(ManufacturingOrderStage).count({ where: { stageId: id } });
    if (onOrders) throw new BadRequestException('المرحلة مستخدمة في أوامر تصنيع — اجعلها غير نشطة بدلاً من حذفها');
    await this.stageRepository.softDelete(id);
  }

  private async assertUniqueName(name: string, exceptId?: string): Promise<void> {
    const same = await this.stageRepository.findOne({ where: { name } });
    if (same && same.id !== exceptId) throw new BadRequestException(`المرحلة «${name}» موجودة بالفعل`);
  }

  // =========================================================
  // ORDER STAGES
  // =========================================================
  /** Copy the product's route onto a new internal order (joins the caller's transaction). */
  async copyFromProduct(order: ManufacturingOrder, manager: EntityManager): Promise<void> {
    await manager.getRepository(ManufacturingOrderStageWorker).delete({ manufacturingOrderId: order.id });
    await manager.getRepository(ManufacturingOrderStage).delete({ manufacturingOrderId: order.id });
    const product = await manager.getRepository(Product).findOne({ where: { id: order.productId } });
    const route = order.factorySupplierId
      ? []
      : await manager.getRepository(ProductStage).find({ where: { productId: order.productId }, order: { sequence: 'ASC' } });
    if (route.length) {
      const masters = await manager.getRepository(ManufacturingStage).find({ where: { id: In(route.map((r) => r.stageId)) }, withDeleted: true });
      const name = new Map(masters.map((s): [string, string] => [s.id, s.name]));
      await manager.getRepository(ManufacturingOrderStage).save(
        route.map((r, i) =>
          manager.getRepository(ManufacturingOrderStage).create({
            manufacturingOrderId: order.id,
            stageId: r.stageId,
            stageName: name.get(r.stageId) ?? '—',
            sequence: i + 1,
            expectedDays: r.expectedDays ?? null,
            unitWage: r.unitWage ?? null,
            status: OrderStageStatus.PENDING,
          }),
        ),
      );
    }
    await manager.getRepository(ManufacturingOrder).update(order.id, { stagesStrictOrder: product?.stagesStrictOrder ?? true });
    await this.refreshSummary(order.id, manager);
  }

  /**
   * Replace an order's stage list from the editor (array order = sequence). A line
   * with `id` keeps its progress; a removed line must not have started; a started
   * stage keeps its master stage.
   */
  async replaceOrderStages(order: ManufacturingOrder, lines: StageRouteLineDto[], manager: EntityManager): Promise<void> {
    if (order.factorySupplierId && lines.length) throw new BadRequestException('مراحل التصنيع للتصنيع الداخلي فقط — الأمر لدى مصنع خارجي');
    const repo = manager.getRepository(ManufacturingOrderStage);
    const current = await repo.find({ where: { manufacturingOrderId: order.id } });
    const byId = new Map(current.map((s): [string, ManufacturingOrderStage] => [s.id, s]));
    const kept = new Set(lines.map((l) => l.id).filter((v): v is string => !!v));
    for (const s of current) {
      if (!kept.has(s.id) && s.status !== OrderStageStatus.PENDING) {
        throw new BadRequestException(`لا يمكن حذف مرحلة «${s.stageName}» — بدأت بالفعل`);
      }
    }
    const masterIds = [...new Set(lines.map((l) => l.stageId))];
    const masters = masterIds.length ? await manager.getRepository(ManufacturingStage).find({ where: { id: In(masterIds) }, withDeleted: true }) : [];
    const masterById = new Map(masters.map((s): [string, ManufacturingStage] => [s.id, s]));
    if (masters.length !== masterIds.length) throw new BadRequestException('إحدى مراحل التصنيع غير موجودة');
    if (masterIds.length !== lines.length) throw new BadRequestException('المرحلة مكررة في أمر التصنيع');

    const workerRepo = manager.getRepository(ManufacturingOrderStageWorker);
    const currentWorkers = current.length ? await workerRepo.find({ where: { orderStageId: In(current.map((s) => s.id)) } }) : [];

    const removed = current.filter((s) => !kept.has(s.id)).map((s) => s.id);
    if (removed.length) {
      await workerRepo.delete({ orderStageId: In(removed) });
      await repo.delete({ manufacturingOrderId: order.id, id: In(removed) });
    }
    const nextWorkers: Array<StageWorkerInput[] | undefined> = [];
    const rows = lines.map((l, i) => {
      const existing = l.id ? byId.get(l.id) : undefined;
      if (l.id && !existing) throw new BadRequestException('سطر مرحلة غير موجود في هذا الأمر');
      if (existing && existing.status !== OrderStageStatus.PENDING && existing.stageId !== l.stageId) {
        throw new BadRequestException(`لا يمكن تغيير مرحلة «${existing.stageName}» بعد بدئها`);
      }
      const row = existing ?? repo.create({ manufacturingOrderId: order.id, status: OrderStageStatus.PENDING });
      row.stageId = l.stageId;
      row.stageName = existing && existing.status !== OrderStageStatus.PENDING ? existing.stageName : masterById.get(l.stageId)!.name;
      row.sequence = i + 1;
      row.expectedDays = l.expectedDays ?? null;
      // Workers + rates: free until the wage is booked (stage done), then locked.
      const had = existing ? currentWorkers.filter((w) => w.orderStageId === existing.id) : [];
      const workers = this.workersFrom(l, row.unitWage ?? null);
      const nextWage = workers?.length
        ? round2(workers.reduce((s, w) => s + round2(w.unitWage), 0))
        : workers === undefined && had.length
          ? row.unitWage ?? null
          : l.unitWage !== undefined ? (l.unitWage === null ? null : round2(l.unitWage)) : row.unitWage ?? null;
      if (existing?.wageJournalEntryId) {
        const same = workers === undefined || this.sameWorkers(had, workers);
        if (!same || round2(Number(nextWage) || 0) !== round2(Number(existing.unitWage) || 0)) {
          throw new BadRequestException(`مرحلة «${existing.stageName}» تمت وأجرها مسجّل للعامل — تراجع عنها أولاً لتغيير العامل أو السعر`);
        }
        nextWorkers.push(undefined);
      } else nextWorkers.push(workers);
      row.unitWage = nextWage;
      return row;
    });
    if (rows.length) await repo.save(rows);
    for (let i = 0; i < rows.length; i++) {
      const w = nextWorkers[i];
      if (w !== undefined) await this.setWorkers(rows[i], w, manager);
    }
    if (rows.length) await repo.save(rows);
    await this.refreshSummary(order.id, manager);
  }

  /** The workers a line / «إنهاء» sends: the list, a legacy single worker, or undefined (unchanged). */
  private workersFrom(input: StageWageInput, currentRate: number | null): StageWorkerInput[] | undefined {
    if (input.workers !== undefined && input.workers !== null) {
      return input.workers.map((w) => ({ employeeId: w.employeeId, unitWage: round2(Number(w.unitWage) || 0) }));
    }
    if (input.employeeId !== undefined) {
      return input.employeeId ? [{ employeeId: input.employeeId, unitWage: round2(Number(input.unitWage ?? currentRate) || 0) }] : [];
    }
    return undefined;
  }

  private sameWorkers(had: ManufacturingOrderStageWorker[], next: StageWorkerInput[]): boolean {
    const key = (xs: { employeeId: string; unitWage: number }[]) => xs.map((w) => `${w.employeeId}:${round2(Number(w.unitWage) || 0)}`).sort().join('|');
    return key(had) === key(next);
  }

  /**
   * Replace a stage's workers. The stage rate becomes the sum of their rates
   * (an empty list keeps the planned rate); employeeName shows them all.
   */
  private async setWorkers(stage: ManufacturingOrderStage, list: StageWorkerInput[], manager: EntityManager): Promise<void> {
    const ids = list.map((w) => w.employeeId);
    if (new Set(ids).size !== ids.length) throw new BadRequestException(`العامل مكرر في مرحلة «${stage.stageName}»`);
    const emps = ids.length ? await manager.getRepository(Employee).find({ where: { id: In(ids) } }) : [];
    if (emps.length !== ids.length) throw new BadRequestException('العامل غير موجود');
    const name = new Map(emps.map((e): [string, string] => [e.id, e.name]));
    const repo = manager.getRepository(ManufacturingOrderStageWorker);
    await repo.delete({ orderStageId: stage.id });
    if (list.length) {
      await repo.save(
        list.map((w) =>
          repo.create({
            orderStageId: stage.id,
            manufacturingOrderId: stage.manufacturingOrderId,
            employeeId: w.employeeId,
            employeeName: name.get(w.employeeId) ?? null,
            unitWage: round2(w.unitWage),
            wageAmount: 0,
          }),
        ),
      );
      stage.unitWage = round2(list.reduce((s, w) => s + round2(w.unitWage), 0));
    }
    stage.employeeId = list[0]?.employeeId ?? null;
    stage.employeeName = list.length ? list.map((w) => name.get(w.employeeId) ?? '').filter(Boolean).join('، ') : null;
  }

  /** Workers of the given order stages, grouped by stage. */
  async workersOf(stageIds: string[], manager: EntityManager = this.dataSource.manager): Promise<Map<string, ManufacturingOrderStageWorker[]>> {
    const rows = stageIds.length
      ? await manager.getRepository(ManufacturingOrderStageWorker).find({ where: { orderStageId: In(stageIds) }, order: { createdAt: 'ASC' } })
      : [];
    const map = new Map<string, ManufacturingOrderStageWorker[]>();
    for (const r of rows) map.set(r.orderStageId, [...(map.get(r.orderStageId) ?? []), r]);
    return map;
  }

  /** The order went to a factory: drop its (unstarted) stages. Back in-house: copy the route. */
  async onFactoryChanged(order: ManufacturingOrder, manager: EntityManager): Promise<void> {
    if (order.factorySupplierId) {
      const started = await manager.getRepository(ManufacturingOrderStage).count({ where: { manufacturingOrderId: order.id, status: In([OrderStageStatus.IN_PROGRESS, OrderStageStatus.DONE]) } });
      if (started) throw new BadRequestException('بدأت مراحل التصنيع الداخلي لهذا الأمر — لا يمكن تحويله لمصنع خارجي');
      await manager.getRepository(ManufacturingOrderStageWorker).delete({ manufacturingOrderId: order.id });
      await manager.getRepository(ManufacturingOrderStage).delete({ manufacturingOrderId: order.id });
      await this.refreshSummary(order.id, manager);
    } else {
      const any = await manager.getRepository(ManufacturingOrderStage).count({ where: { manufacturingOrderId: order.id } });
      if (!any) await this.copyFromProduct(order, manager);
    }
  }

  /** An order's stages with who moved them, for the details page. */
  async listForOrder(orderId: string): Promise<Array<ManufacturingOrderStage & { startedByName: string | null; completedByName: string | null; workers: { employeeId: string; employeeName: string | null; unitWage: number; wageAmount: number }[] }>> {
    const rows = await this.dataSource.getRepository(ManufacturingOrderStage).find({ where: { manufacturingOrderId: orderId }, order: { sequence: 'ASC' } });
    const userIds = [...new Set(rows.flatMap((r) => [r.startedBy, r.completedBy]).filter((v): v is string => !!v))];
    const users = userIds.length ? await this.dataSource.getRepository(User).find({ where: { id: In(userIds) } }) : [];
    const name = new Map(users.map((u): [string, string] => [u.id, u.fullName]));
    const workers = await this.workersOf(rows.map((r) => r.id));
    return rows.map((r) => ({
      ...r,
      workers: (workers.get(r.id) ?? []).map((w) => ({ employeeId: w.employeeId, employeeName: w.employeeName, unitWage: Number(w.unitWage) || 0, wageAmount: Number(w.wageAmount) || 0 })),
      startedByName: r.startedByLabel ?? (r.startedBy ? name.get(r.startedBy) ?? null : null),
      completedByName: r.completedByLabel ?? (r.completedBy ? name.get(r.completedBy) ?? null : null),
    }));
  }

  // =========================================================
  // PROGRESS (operations supervisor)
  // =========================================================
  async start(orderId: string, stageRowId: string, notes: string | null | undefined, actorId?: string, branchScope: BranchScope = null) {
    return this.move(orderId, stageRowId, 'start', notes, actorId, branchScope);
  }

  async complete(
    orderId: string,
    stageRowId: string,
    notes: string | null | undefined,
    actorId?: string,
    branchScope: BranchScope = null,
    wage: StageWageInput = {},
  ) {
    return this.move(orderId, stageRowId, 'complete', notes, actorId, branchScope, wage);
  }

  /** Undo the last move on a stage (done → in progress, in progress → not started). */
  async undo(orderId: string, stageRowId: string, notes: string | null | undefined, actorId?: string, branchScope: BranchScope = null) {
    return this.move(orderId, stageRowId, 'undo', notes, actorId, branchScope);
  }

  /** The employee portal («التصنيع»): same rules, the mover recorded by name. */
  async moveFromPortal(
    orderId: string,
    stageRowId: string,
    action: 'start' | 'complete' | 'undo',
    notes: string | null | undefined,
    actorId: string | undefined,
    actorLabel: string,
    branchScope: BranchScope,
    wage: StageWageInput = {},
  ) {
    return this.move(orderId, stageRowId, action, notes, actorId, branchScope, wage, actorLabel);
  }

  private async move(
    orderId: string,
    stageRowId: string,
    action: 'start' | 'complete' | 'undo',
    notes: string | null | undefined,
    actorId: string | undefined,
    branchScope: BranchScope,
    wage: StageWageInput = {},
    actorLabel: string | null = null,
  ) {
    return this.dataSource.transaction(async (manager) => {
      const order = await manager.getRepository(ManufacturingOrder).findOne({ where: { id: orderId }, lock: { mode: 'pessimistic_write' } });
      if (!order || !isWithinBranchScope(order.branchId, branchScope)) throw new NotFoundException('لم يتم العثور على أمر التصنيع');
      if (!PROGRESS_STATUSES.includes(order.status)) {
        throw new BadRequestException('لا يمكن تحديث مراحل أمر تم إنتاجه أو منتهٍ أو ملغى');
      }
      const repo = manager.getRepository(ManufacturingOrderStage);
      const stages = await repo.find({ where: { manufacturingOrderId: orderId }, order: { sequence: 'ASC' } });
      const stage = stages.find((s) => s.id === stageRowId);
      if (!stage) throw new NotFoundException('المرحلة غير موجودة في هذا الأمر');
      const before = stages.filter((s) => s.sequence < stage.sequence);
      const after = stages.filter((s) => s.sequence > stage.sequence);
      const now = new Date();

      if (action === 'start' || action === 'complete') {
        if (stage.status === OrderStageStatus.DONE) throw new BadRequestException(`مرحلة «${stage.stageName}» تمت بالفعل`);
        if (action === 'start' && stage.status === OrderStageStatus.IN_PROGRESS) throw new BadRequestException(`مرحلة «${stage.stageName}» جارية بالفعل`);
        // Strict route: every earlier stage must be done first.
        const open = before.find((s) => s.status !== OrderStageStatus.DONE);
        if (order.stagesStrictOrder && open) {
          throw new BadRequestException(`الترتيب إجباري — أنهِ مرحلة «${open.stageName}» أولاً`);
        }
        if (stage.status === OrderStageStatus.PENDING) {
          stage.status = OrderStageStatus.IN_PROGRESS;
          stage.startedAt = now;
          stage.startedBy = actorId ?? null;
          stage.startedByLabel = actorLabel;
        }
        if (action === 'complete') {
          // Who did it (replaces the order's list when sent). Only a rate → the single
          // worker's rate, or the stage's planned rate when it has no workers yet.
          let workers = this.workersFrom(wage, stage.unitWage ?? null);
          if (workers === undefined && wage.unitWage !== undefined) {
            const had = (await this.workersOf([stage.id], manager)).get(stage.id) ?? [];
            if (had.length === 1) workers = [{ employeeId: had[0].employeeId, unitWage: round2(Number(wage.unitWage) || 0) }];
            else if (!had.length) stage.unitWage = wage.unitWage === null ? null : round2(wage.unitWage);
          }
          if (workers !== undefined) await this.setWorkers(stage, workers, manager);
          stage.status = OrderStageStatus.DONE;
          stage.completedAt = now;
          stage.completedBy = actorId ?? null;
          stage.completedByLabel = actorLabel;
          await this.bookWage(order, stage, actorId, manager);
        }
      } else {
        if (stage.status === OrderStageStatus.PENDING) throw new BadRequestException(`مرحلة «${stage.stageName}» لم تبدأ بعد`);
        // Strict route: a stage can't go back while a later one has started.
        const later = after.find((s) => s.status !== OrderStageStatus.PENDING);
        if (order.stagesStrictOrder && later) {
          throw new BadRequestException(`الترتيب إجباري — تراجع عن مرحلة «${later.stageName}» أولاً`);
        }
        if (stage.status === OrderStageStatus.DONE) {
          await this.reverseWage(order, stage, notes?.trim() || 'تراجع عن إنهاء المرحلة', actorId, manager);
          stage.status = OrderStageStatus.IN_PROGRESS;
          stage.completedAt = null;
          stage.completedBy = null;
          stage.completedByLabel = null;
        } else {
          stage.status = OrderStageStatus.PENDING;
          stage.startedAt = null;
          stage.startedBy = null;
          stage.startedByLabel = null;
        }
      }
      if (notes !== undefined && notes !== null && notes.trim()) {
        stage.notes = [stage.notes, notes.trim()].filter(Boolean).join(' — ');
      }
      await repo.save(stage);
      await this.refreshSummary(orderId, manager);
      return manager.getRepository(ManufacturingOrder).findOne({ where: { id: orderId } });
    });
  }

  // =========================================================
  // WORKER WAGES (أجور العمال)
  // =========================================================
  /**
   * A finished stage earns its worker unit wage × order quantity, booked at once:
   *   DR the product's cost (inventory) account — like the fee / direct material,
   *      it becomes part of the finished product's cost at production;
   *   CR «أجور تصنيع مستحقة» for the employee (paid via payroll or a wage payment).
   * Nothing is booked for a 0 wage or an external-factory order.
   */
  private async bookWage(order: ManufacturingOrder, stage: ManufacturingOrderStage, actorId: string | undefined, manager: EntityManager): Promise<void> {
    const qty = Number(order.quantity) || 0;
    const workerRepo = manager.getRepository(ManufacturingOrderStageWorker);
    const workers = (await this.workersOf([stage.id], manager)).get(stage.id) ?? [];
    for (const w of workers) w.wageAmount = round2((Number(w.unitWage) || 0) * qty);
    const amount = workers.length ? round2(workers.reduce((s, w) => s + w.wageAmount, 0)) : round2((Number(stage.unitWage) || 0) * qty);
    stage.wageAmount = 0;
    stage.wageJournalEntryId = null;
    if (order.factorySupplierId || amount <= 0) return;
    if (!workers.length) throw new BadRequestException(`حدد العامل اللي نفّذ مرحلة «${stage.stageName}» — أجرها ${amount} يتسجّل له`);
    const settings = await manager.getRepository(AccountingSetting).findOne({ where: {} });
    if (!settings?.manufacturingWagesPayableAccountId) {
      throw new BadRequestException('حساب أجور التصنيع المستحقة للعمال غير محدد في إعدادات المحاسبة');
    }
    const product = await manager.getRepository(Product).findOne({ where: { id: order.productId } });
    if (!product) throw new BadRequestException('المنتج المُصنّع غير موجود');
    await applyEffectiveAccounts([product], manager);
    const costAcc = product.inventoryAccountId ?? settings.finishedGoodsInventoryAccountId;
    if (!costAcc) throw new BadRequestException(missingAccountMessage('inventory', product.name));

    // The stage's workshop center tags the wage loaded into the product (the order's
    // internal-production center applies when the stage has none or it is unusable).
    const stageCenter = stage.stageId
      ? ((await manager.getRepository(ManufacturingStage).findOne({ where: { id: stage.stageId }, select: { id: true, costCenterId: true } }))?.costCenterId ?? null)
      : null;
    const usableCenter = stageCenter
      ? await manager.getRepository(CostCenter).exists({ where: { id: stageCenter, isActive: true, isHeader: false } })
      : false;

    const date = businessToday();
    const { fiscalYear, period } = await this.postingContext(date, manager);
    const ref = `أمر تصنيع ${order.orderNumber ?? ''}`;
    const what = `أجر مرحلة «${stage.stageName}» — ${workers.map((w) => w.employeeName ?? '').join('، ')} (${Number(stage.unitWage)} × ${qty})`;
    const je = await this.journals.createSystemJournalEntry(
      {
        sourceType: JournalSourceType.MANUFACTURING,
        sourceId: order.id,
        sourceNumber: order.orderNumber,
        entryDate: date,
        fiscalYearId: fiscalYear.id,
        accountingPeriodId: period.id,
        branchId: order.branchId,
        description: `${what} — ${ref} — ${order.productName ?? ''}`,
        lines: [
          { accountId: costAcc, debit: amount, credit: 0, productId: order.productId, costCenterId: usableCenter ? stageCenter : null, description: `تحميل ${what} على تكلفة ${order.productName ?? 'المنتج'} — ${ref}` },
          // One credit per worker: his rate × quantity, on his own subledger.
          ...workers
            .filter((w) => w.wageAmount > 0)
            .map((w) => ({
              accountId: settings.manufacturingWagesPayableAccountId!,
              debit: 0,
              credit: w.wageAmount,
              employeeId: w.employeeId,
              description: `أجر مرحلة «${stage.stageName}» مستحق للعامل ${w.employeeName ?? ''} (${Number(w.unitWage)} × ${qty}) — ${ref}`,
            })),
        ],
        actorId: actorId ?? null,
      },
      manager,
    );
    stage.wageAmount = amount;
    stage.wageJournalEntryId = je.id;
    await workerRepo.save(workers);
  }

  /** Undo a booked stage wage (opposite entry, employee kept). */
  private async reverseWage(order: ManufacturingOrder, stage: ManufacturingOrderStage, reason: string, actorId: string | undefined, manager: EntityManager): Promise<void> {
    if (!stage.wageJournalEntryId) return;
    const original = await manager.getRepository(JournalEntry).findOne({ where: { id: stage.wageJournalEntryId }, relations: { lines: true } });
    if (original && !original.reversalJournalEntryId) {
      const date = businessToday();
      const { fiscalYear, period } = await this.postingContext(date, manager);
      const description = `عكس أجر مرحلة «${stage.stageName}» — أمر تصنيع ${order.orderNumber ?? ''} — ${reason}`;
      const reversal = await this.journals.createSystemJournalEntry(
        {
          sourceType: JournalSourceType.MANUFACTURING,
          sourceId: order.id,
          sourceNumber: order.orderNumber,
          entryDate: date,
          fiscalYearId: fiscalYear.id,
          accountingPeriodId: period.id,
          branchId: order.branchId,
          description,
          reversalOfJournalEntryId: original.id,
          lines: buildReversalLines(original.lines, description),
          actorId: actorId ?? null,
        },
        manager,
      );
      await this.journals.markEntryReversed(original.id, reversal.id, reason, actorId, manager);
    }
    stage.wageAmount = 0;
    stage.wageJournalEntryId = null;
    await manager.getRepository(ManufacturingOrderStageWorker).update({ orderStageId: stage.id }, { wageAmount: 0 });
  }

  /** Wages booked on the order's stages (part of its production cost). */
  async laborCostOf(orderId: string, manager: EntityManager): Promise<number> {
    const rows = await manager.getRepository(ManufacturingOrderStage).find({ where: { manufacturingOrderId: orderId } });
    return round2(rows.filter((r) => r.wageJournalEntryId).reduce((s, r) => s + (Number(r.wageAmount) || 0), 0));
  }

  /** Wages expected on the order: booked ones + unit wage × quantity for the rest. */
  async plannedLaborOf(order: ManufacturingOrder, manager: EntityManager): Promise<number> {
    if (order.factorySupplierId) return 0;
    const rows = await manager.getRepository(ManufacturingOrderStage).find({ where: { manufacturingOrderId: order.id } });
    return round2(rows.reduce((s, r) => s + (r.wageJournalEntryId ? Number(r.wageAmount) || 0 : (Number(r.unitWage) || 0) * (Number(order.quantity) || 0)), 0));
  }

  async hasBookedWages(orderId: string, manager?: EntityManager): Promise<boolean> {
    const repo = (manager ?? this.dataSource.manager).getRepository(ManufacturingOrderStage);
    const rows = await repo.find({ where: { manufacturingOrderId: orderId } });
    return rows.some((r) => !!r.wageJournalEntryId);
  }

  /**
   * After cancel / reverse-production mirrored every manufacturing entry of the
   * order (wage entries included): the stage wages are no longer booked.
   */
  async clearBookedWages(orderId: string, manager: EntityManager): Promise<void> {
    await manager.getRepository(ManufacturingOrderStage).update({ manufacturingOrderId: orderId }, { wageJournalEntryId: null, wageAmount: 0 });
    await manager.getRepository(ManufacturingOrderStageWorker).update({ manufacturingOrderId: orderId }, { wageAmount: 0 });
  }

  private async postingContext(date: string, manager: EntityManager): Promise<{ fiscalYear: FiscalYear; period: AccountingPeriod }> {
    const period = await manager
      .getRepository(AccountingPeriod)
      .createQueryBuilder('p')
      .where('p.startDate <= :d AND p.endDate >= :d', { d: date })
      .andWhere('p.isClosed = false')
      .getOne();
    if (!period) throw new BadRequestException('لا توجد فترة محاسبية مفتوحة تشمل هذا التاريخ');
    const fiscalYear = await manager.getRepository(FiscalYear).findOne({ where: { id: period.fiscalYearId } });
    if (!fiscalYear) throw new NotFoundException('السنة المالية غير موجودة');
    if (fiscalYear.isClosed) throw new BadRequestException('السنة المالية مغلقة');
    return { fiscalYear, period };
  }

  /** Refuse producing while a stage is not done (called by produce()). */
  async assertAllDone(orderId: string, manager: EntityManager): Promise<void> {
    const open = await manager.getRepository(ManufacturingOrderStage).find({
      where: { manufacturingOrderId: orderId, status: In([OrderStageStatus.PENDING, OrderStageStatus.IN_PROGRESS]) },
      order: { sequence: 'ASC' },
    });
    if (open.length) {
      throw new BadRequestException(`لم تكتمل مراحل التصنيع — المتبقي: ${open.map((s) => s.stageName).join('، ')}`);
    }
  }

  /** Keep the order's «current stage» summary in step with its stage rows. */
  async refreshSummary(orderId: string, manager: EntityManager): Promise<void> {
    const stages = await manager.getRepository(ManufacturingOrderStage).find({ where: { manufacturingOrderId: orderId }, order: { sequence: 'ASC' } });
    const done = stages.filter((s) => s.status === OrderStageStatus.DONE).length;
    const current = stages.find((s) => s.status === OrderStageStatus.IN_PROGRESS) ?? stages.find((s) => s.status === OrderStageStatus.PENDING) ?? null;
    await manager.getRepository(ManufacturingOrder).update(orderId, {
      stagesTotal: stages.length,
      stagesDone: done,
      currentStageId: current?.stageId ?? null,
      currentStageName: current?.stageName ?? null,
      currentStageStatus: !stages.length ? null : current ? current.status : OrderStageStatus.DONE,
    });
  }
}
