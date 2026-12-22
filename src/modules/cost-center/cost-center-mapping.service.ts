import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { CostCenter } from './entities/cost-center.entity';
import {
  CostCenterMappingKind,
  SetCostCenterMappingDto,
} from './dto/cost-center-mapping.dto';

export interface MappingRow {
  id: string;
  code: string | null;
  name: string;
  costCenterId: string | null;
}

export interface EmployeeMappingRow extends MappingRow {
  departmentName: string | null;
  /** The department's center — what the employee falls back to. */
  departmentCostCenterId: string | null;
}

export interface CostCenterMappings {
  settings: {
    internalProductionCostCenterId: string | null;
    externalManufacturingCostCenterId: string | null;
    requireCostCenter: boolean;
  };
  branches: MappingRow[];
  departments: MappingRow[];
  employees: EmployeeMappingRow[];
  stages: MappingRow[];
  warehouses: MappingRow[];
}

/** Table / column each mapping kind writes (whitelist — never built from input). */
const TARGET: Record<
  Exclude<CostCenterMappingKind, 'internal' | 'external'>,
  { table: string; column: string; notFound: string }
> = {
  branch: {
    table: 'branches',
    column: 'sales_cost_center_id',
    notFound: 'الفرع غير موجود',
  },
  department: {
    table: 'departments',
    column: 'cost_center_id',
    notFound: 'القسم غير موجود',
  },
  employee: {
    table: 'employees',
    column: 'cost_center_id',
    notFound: 'الموظف غير موجود',
  },
  stage: {
    table: 'manufacturing_stages',
    column: 'cost_center_id',
    notFound: 'مرحلة التصنيع غير موجودة',
  },
  warehouse: {
    table: 'warehouses',
    column: 'cost_center_id',
    notFound: 'المخزن غير موجود',
  },
};

/**
 * Where documents take their cost center from (phase 2): branch → sales,
 * department / employee → payroll, stage → workers' wages, warehouse → stock
 * adjustments, settings → internal / external manufacturing.
 */
@Injectable()
export class CostCenterMappingService {
  constructor(private readonly dataSource: DataSource) {}

  async list(): Promise<CostCenterMappings> {
    const q = <T>(sql: string) => this.dataSource.query<T[]>(sql);
    const [settings] = await q<{
      i: string | null;
      e: string | null;
      r: number | string;
    }>(
      'SELECT internal_production_cost_center_id AS i, external_manufacturing_cost_center_id AS e, require_cost_center AS r FROM accounting_settings LIMIT 1',
    );
    const [branches, departments, employees, stages, warehouses] =
      await Promise.all([
        q<MappingRow>(
          'SELECT id, code, name, sales_cost_center_id AS costCenterId FROM branches WHERE deleted_at IS NULL ORDER BY code',
        ),
        q<MappingRow>(
          'SELECT id, code, name, cost_center_id AS costCenterId FROM departments WHERE deleted_at IS NULL ORDER BY code',
        ),
        q<EmployeeMappingRow>(
          `SELECT e.id, e.code, e.name, e.cost_center_id AS costCenterId,
                  d.name AS departmentName, d.cost_center_id AS departmentCostCenterId
             FROM employees e LEFT JOIN departments d ON d.id = e.department_id
            WHERE e.deleted_at IS NULL AND e.is_active = 1
            ORDER BY e.code`,
        ),
        q<MappingRow>(
          'SELECT id, NULL AS code, name, cost_center_id AS costCenterId FROM manufacturing_stages WHERE deleted_at IS NULL ORDER BY sort_order, name',
        ),
        q<MappingRow>(
          'SELECT id, code, name, cost_center_id AS costCenterId FROM warehouses WHERE deleted_at IS NULL ORDER BY code',
        ),
      ]);
    return {
      settings: {
        internalProductionCostCenterId: settings?.i ?? null,
        externalManufacturingCostCenterId: settings?.e ?? null,
        requireCostCenter: Number(settings?.r) === 1,
      },
      branches,
      departments,
      employees,
      stages,
      warehouses,
    };
  }

  async set(dto: SetCostCenterMappingDto): Promise<CostCenterMappings> {
    const centerId = dto.costCenterId ?? null;
    if (centerId) {
      const c = await this.dataSource
        .getRepository(CostCenter)
        .findOne({ where: { id: centerId } });
      if (!c) throw new BadRequestException('مركز التكلفة المختار غير موجود');
      if (c.isHeader)
        throw new BadRequestException(
          `«${c.name}» مركز رئيسي للتجميع فقط — اختر مركزاً فرعياً`,
        );
      if (!c.isActive)
        throw new BadRequestException(`مركز التكلفة «${c.name}» غير نشط`);
    }

    if (dto.kind === 'internal' || dto.kind === 'external') {
      const column =
        dto.kind === 'internal'
          ? 'internal_production_cost_center_id'
          : 'external_manufacturing_cost_center_id';
      await this.updateSettings(`${column} = ?`, [centerId]);
      return this.list();
    }

    const t = TARGET[dto.kind];
    const found = await this.dataSource.query<{ id: string }[]>(
      `SELECT id FROM \`${t.table}\` WHERE id = ? AND deleted_at IS NULL`,
      [dto.id],
    );
    if (!found.length) throw new NotFoundException(t.notFound);
    await this.dataSource.query(
      `UPDATE \`${t.table}\` SET \`${t.column}\` = ? WHERE id = ?`,
      [centerId, dto.id],
    );
    return this.list();
  }

  async setRequire(requireCostCenter: boolean): Promise<CostCenterMappings> {
    await this.updateSettings('require_cost_center = ?', [
      requireCostCenter ? 1 : 0,
    ]);
    return this.list();
  }

  private async updateSettings(set: string, params: unknown[]): Promise<void> {
    const rows = await this.dataSource.query<{ id: string }[]>(
      'SELECT id FROM accounting_settings LIMIT 1',
    );
    if (!rows.length)
      throw new BadRequestException('يجب ضبط إعدادات المحاسبة أولاً');
    await this.dataSource.query(
      `UPDATE accounting_settings SET ${set} WHERE id = ?`,
      [...params, rows[0].id],
    );
  }
}
