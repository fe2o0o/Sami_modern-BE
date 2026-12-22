import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { CostCenter } from './entities/cost-center.entity';
import { CreateCostCenterDto } from './dto/create-cost-center.dto';
import { UpdateCostCenterDto } from './dto/update-cost-center.dto';
import { CostCenterType } from './enums/cost-center.enum';

export interface CostCenterTreeNode extends CostCenter {
  /** Posted + draft journal lines tagged with this center (not its children). */
  lineCount: number;
  children: CostCenterTreeNode[];
}

export interface CostCenterLookup {
  id: string;
  code: string;
  name: string;
  nameEn: string | null;
  type: CostCenterType;
}

/**
 * Cost centers: a tree like the chart of accounts. A center that gets a child
 * becomes a header (grouping only); journal lines are tagged with leaf centers.
 * A center that is used (journal lines, an account's default) can be
 * deactivated but not deleted, so history never loses its tag.
 */
@Injectable()
export class CostCenterService {
  constructor(
    @InjectRepository(CostCenter)
    private readonly repository: Repository<CostCenter>,
    private readonly dataSource: DataSource,
  ) {}

  async tree(): Promise<CostCenterTreeNode[]> {
    const [rows, counts] = await Promise.all([
      this.repository.find({ order: { code: 'ASC' } }),
      this.dataSource.query<{ id: string; n: string | number }[]>(
        `SELECT cost_center_id AS id, COUNT(*) AS n FROM journal_entry_lines
          WHERE cost_center_id IS NOT NULL AND deleted_at IS NULL GROUP BY cost_center_id`,
      ),
    ]);
    const used = new Map(counts.map((c) => [c.id, Number(c.n)]));
    const nodes = new Map<string, CostCenterTreeNode>();
    for (const r of rows)
      nodes.set(r.id, {
        ...r,
        lineCount: used.get(r.id) ?? 0,
        children: [],
      });
    const roots: CostCenterTreeNode[] = [];
    for (const n of nodes.values()) {
      const parent = n.parentId ? nodes.get(n.parentId) : undefined;
      if (parent) parent.children.push(n);
      else roots.push(n);
    }
    return roots;
  }

  /** Active leaf centers — the ones a journal line can carry. */
  async postingCenters(): Promise<CostCenterLookup[]> {
    const rows = await this.repository.find({
      where: { isActive: true, isHeader: false },
      select: { id: true, code: true, name: true, nameEn: true, type: true },
      order: { code: 'ASC' },
    });
    return rows.map((r) => ({
      id: r.id,
      code: r.code,
      name: `${r.code} - ${r.name}`,
      nameEn: r.nameEn ? `${r.code} - ${r.nameEn}` : null,
      type: r.type,
    }));
  }

  async findOne(id: string): Promise<CostCenter> {
    const row = await this.repository.findOne({ where: { id } });
    if (!row) throw new NotFoundException('لم يتم العثور على مركز التكلفة');
    return row;
  }

  async create(
    dto: CreateCostCenterDto,
    actorId?: string,
  ): Promise<CostCenter> {
    await this.ensureCodeUnique(dto.code.trim());
    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(CostCenter);
      let parent: CostCenter | null = null;
      if (dto.parentId) {
        parent = await repo.findOne({ where: { id: dto.parentId } });
        if (!parent)
          throw new NotFoundException('لم يتم العثور على المركز الأب');
        await this.makeHeader(parent, actorId, manager);
      }
      return repo.save(
        repo.create({
          code: dto.code.trim(),
          name: dto.name.trim(),
          nameEn: dto.nameEn?.trim() || null,
          // A child inherits its parent's type unless one is chosen.
          type: dto.type ?? parent?.type ?? CostCenterType.ADMIN,
          parentId: parent?.id ?? null,
          level: parent ? parent.level + 1 : 1,
          isHeader: dto.isHeader ?? false,
          isActive: dto.isActive ?? true,
          notes: dto.notes ?? null,
          createdBy: actorId ?? null,
        }),
      );
    });
  }

  async update(
    id: string,
    dto: UpdateCostCenterDto,
    actorId?: string,
  ): Promise<CostCenter> {
    const center = await this.findOne(id);
    if (dto.code !== undefined && dto.code.trim() !== center.code)
      await this.ensureCodeUnique(dto.code.trim(), id);

    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(CostCenter);
      const childCount = await repo.count({ where: { parentId: id } });

      let levelChanged = false;
      if (
        dto.parentId !== undefined &&
        (dto.parentId ?? null) !== center.parentId
      ) {
        if (dto.parentId === id)
          throw new BadRequestException('لا يمكن جعل المركز أباً لنفسه');
        let level = 1;
        if (dto.parentId) {
          const parent = await repo.findOne({ where: { id: dto.parentId } });
          if (!parent)
            throw new NotFoundException('لم يتم العثور على المركز الأب');
          await this.assertNotDescendant(id, dto.parentId, manager);
          await this.makeHeader(parent, actorId, manager);
          level = parent.level + 1;
        }
        center.parentId = dto.parentId ?? null;
        center.level = level;
        levelChanged = true;
      }

      const wantsHeader = dto.isHeader ?? center.isHeader;
      if (!wantsHeader && childCount > 0)
        throw new BadRequestException(
          'المركز له مراكز فرعية — يبقى مركزاً رئيسياً',
        );
      if (
        wantsHeader &&
        !center.isHeader &&
        (await this.lineCount(id, manager)) > 0
      ) {
        throw new BadRequestException(
          'لا يمكن تحويل المركز لرئيسي — عليه قيود مسجّلة',
        );
      }

      if (dto.code !== undefined) center.code = dto.code.trim();
      if (dto.name !== undefined) center.name = dto.name.trim();
      if (dto.nameEn !== undefined) center.nameEn = dto.nameEn?.trim() || null;
      if (dto.type !== undefined) center.type = dto.type;
      if (dto.notes !== undefined) center.notes = dto.notes ?? null;
      if (dto.isActive !== undefined) center.isActive = dto.isActive;
      center.isHeader = childCount > 0 ? true : wantsHeader;
      center.updatedBy = actorId ?? null;

      const saved = await repo.save(center);
      if (levelChanged)
        await this.recomputeLevels(saved.id, saved.level, manager);
      return saved;
    });
  }

  async toggleActive(id: string, actorId?: string): Promise<CostCenter> {
    const center = await this.findOne(id);
    center.isActive = !center.isActive;
    center.updatedBy = actorId ?? null;
    return this.repository.save(center);
  }

  async remove(id: string, actorId?: string): Promise<void> {
    await this.findOne(id);
    if (await this.repository.count({ where: { parentId: id } })) {
      throw new BadRequestException('لا يمكن حذف مركز له مراكز فرعية');
    }
    if ((await this.lineCount(id, this.dataSource.manager)) > 0) {
      throw new BadRequestException(
        'لا يمكن حذف مركز عليه قيود — يمكنك إيقافه بدلاً من ذلك',
      );
    }
    const [acc] = await this.dataSource.query<{ n: string | number }[]>(
      'SELECT COUNT(*) AS n FROM chart_of_accounts WHERE default_cost_center_id = ? AND deleted_at IS NULL',
      [id],
    );
    if (Number(acc?.n ?? 0) > 0) {
      throw new BadRequestException(
        'لا يمكن حذف مركز مستخدم كمركز افتراضي لحسابات — غيّره في الحسابات أولاً',
      );
    }
    const [mapped] = await this.dataSource.query<{ n: string | number }[]>(
      `SELECT
         (SELECT COUNT(*) FROM branches WHERE sales_cost_center_id = ? AND deleted_at IS NULL)
       + (SELECT COUNT(*) FROM departments WHERE cost_center_id = ? AND deleted_at IS NULL)
       + (SELECT COUNT(*) FROM employees WHERE cost_center_id = ? AND deleted_at IS NULL)
       + (SELECT COUNT(*) FROM manufacturing_stages WHERE cost_center_id = ? AND deleted_at IS NULL)
       + (SELECT COUNT(*) FROM warehouses WHERE cost_center_id = ? AND deleted_at IS NULL)
       + (SELECT COUNT(*) FROM accounting_settings WHERE internal_production_cost_center_id = ? OR external_manufacturing_cost_center_id = ?) AS n`,
      [id, id, id, id, id, id, id],
    );
    if (Number(mapped?.n ?? 0) > 0) {
      throw new BadRequestException(
        'لا يمكن حذف مركز مربوط بفرع أو قسم أو موظف أو مرحلة أو مخزن أو بإعدادات التصنيع — فك الربط من «الربط» أولاً',
      );
    }
    await this.repository.update(id, { deletedBy: actorId ?? null });
    await this.repository.softDelete(id);
  }

  // ---------------------------------------------------------------
  private async ensureCodeUnique(
    code: string,
    ignoreId?: string,
  ): Promise<void> {
    const existing = await this.repository.findOne({
      where: { code },
      withDeleted: true,
    });
    if (existing && existing.id !== ignoreId)
      throw new ConflictException('كود مركز التكلفة مستخدم بالفعل');
  }

  /** A parent only groups: it can't already carry journal lines. */
  private async makeHeader(
    parent: CostCenter,
    actorId: string | undefined,
    manager = this.dataSource.manager,
  ): Promise<void> {
    if (parent.isHeader) return;
    if ((await this.lineCount(parent.id, manager)) > 0) {
      throw new BadRequestException(
        `لا يمكن إضافة مراكز فرعية تحت «${parent.name}» — عليه قيود مسجّلة`,
      );
    }
    parent.isHeader = true;
    parent.updatedBy = actorId ?? null;
    await manager.getRepository(CostCenter).save(parent);
  }

  private async lineCount(
    id: string,
    manager = this.dataSource.manager,
  ): Promise<number> {
    const [r] = await manager.query<{ n: string | number }[]>(
      'SELECT COUNT(*) AS n FROM journal_entry_lines WHERE cost_center_id = ? AND deleted_at IS NULL',
      [id],
    );
    return Number(r?.n ?? 0);
  }

  private async assertNotDescendant(
    id: string,
    newParentId: string,
    manager = this.dataSource.manager,
  ): Promise<void> {
    let cursor: string | null = newParentId;
    while (cursor) {
      if (cursor === id)
        throw new BadRequestException(
          'لا يمكن نقل المركز تحت أحد مراكزه الفرعية',
        );
      const p: CostCenter | null = await manager
        .getRepository(CostCenter)
        .findOne({
          where: { id: cursor },
          select: { id: true, parentId: true },
        });
      cursor = p?.parentId ?? null;
    }
  }

  private async recomputeLevels(
    parentId: string,
    parentLevel: number,
    manager = this.dataSource.manager,
  ): Promise<void> {
    const repo = manager.getRepository(CostCenter);
    for (const child of await repo.find({ where: { parentId } })) {
      child.level = parentLevel + 1;
      await repo.save(child);
      await this.recomputeLevels(child.id, child.level, manager);
    }
  }
}
