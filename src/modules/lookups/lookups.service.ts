import { CostCenter } from '../cost-center/entities/cost-center.entity';
import { PRODUCT_ACCOUNT_FIELDS, accountFitsRule } from '../accounting-setting/account-rule.check';
import { productUnitCosts } from '../product/product-cost.util';
import { ManufacturingStage } from '../manufacturing/entities/manufacturing-stage.entity';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { ProductComponent } from '../product/entities/product-component.entity';
import { ProductStage } from '../product/entities/product-stage.entity';
import { Branch } from '../branch/entities/branch.entity';
import { Warehouse } from '../warehouse/entities/warehouse.entity';
import { Role } from '../role/entities/role.entity';
import { FiscalYear } from '../fiscal-year/entities/fiscal-year.entity';
import { ChartOfAccount } from '../chart-of-account/entities/chart-of-account.entity';
import { INVENTORY_SUB_TYPES } from '../journal-entry/journal-entry-subledger.service';
import { Unit } from '../unit/entities/unit.entity';
import { Brand } from '../brand/entities/brand.entity';
import { ProductCategory } from '../product-category/entities/product-category.entity';
import { Customer } from '../customer/entities/customer.entity';
import { Supplier } from '../supplier/entities/supplier.entity';
import { Employee } from '../employee/entities/employee.entity';
import { Product } from '../product/entities/product.entity';
import { AccountingSetting } from '../accounting-setting/entities/accounting-setting.entity';
import { Treasury } from '../treasury/entities/treasury.entity';
import { BankAccount } from '../bank-account/entities/bank-account.entity';
import { Department } from '../hr/entities/department.entity';
import { JobGrade } from '../hr/entities/job-grade.entity';
import { User } from '../user/entities/user.entity';
import {
  WAREHOUSE_TYPE_LABELS,
  WarehouseType,
} from '../warehouse/enums/warehouse-type.enum';
import {
  AccountSubType,
  AccountType,
} from '../chart-of-account/enums/account.enum';

export interface LookupItem {
  id: string;
  name: string;
}

export interface CustomerLookupItem extends LookupItem {
  nameEn: string | null;
  code: string;
  mobile: string | null;
}

export interface WarehouseLookupItem extends LookupItem {
  branchId: string | null;
}

export interface EmployeeLookupItem extends LookupItem {
  code: string;
  commissionRate: number;
}

export interface WarehouseTypeLookupItem {
  value: WarehouseType;
  name: string;
}

/** A treasury / bank account together with the GL account it posts through. */
export interface CashEntityLookupItem extends LookupItem {
  accountId: string;
}

/**
 * Which GL accounts carry a subledger — the journal editor uses this to ask for
 * a customer/supplier on the control accounts and to show which treasury/bank a
 * cash line lands in.
 */
export interface SubledgerAccountsLookup {
  customerControlAccountId: string | null;
  supplierControlAccountId: string | null;
  /** Accounts whose journal lines must name an employee (custody / advances). */
  employeeAccountIds: string[];
  /** Inventory accounts: journal lines on them name the product. */
  inventoryAccountIds: string[];
  treasuries: CashEntityLookupItem[];
  bankAccounts: CashEntityLookupItem[];
}

@Injectable()
export class LookupsService {
  constructor(
    @InjectRepository(Branch)
    private readonly branchRepository: Repository<Branch>,
    @InjectRepository(Warehouse)
    private readonly warehouseRepository: Repository<Warehouse>,
    @InjectRepository(Role)
    private readonly roleRepository: Repository<Role>,
    @InjectRepository(FiscalYear)
    private readonly fiscalYearRepository: Repository<FiscalYear>,
    @InjectRepository(ChartOfAccount)
    private readonly accountRepository: Repository<ChartOfAccount>,
    @InjectRepository(Unit)
    private readonly unitRepository: Repository<Unit>,
    @InjectRepository(Brand)
    private readonly brandRepository: Repository<Brand>,
    @InjectRepository(ProductCategory)
    private readonly categoryRepository: Repository<ProductCategory>,
    @InjectRepository(Customer)
    private readonly customerRepository: Repository<Customer>,
    @InjectRepository(Supplier)
    private readonly supplierRepository: Repository<Supplier>,
    @InjectRepository(Employee)
    private readonly employeeRepository: Repository<Employee>,
    @InjectRepository(Product)
    private readonly productRepository: Repository<Product>,
    @InjectRepository(AccountingSetting)
    private readonly settingsRepository: Repository<AccountingSetting>,
    @InjectRepository(Treasury)
    private readonly treasuryRepository: Repository<Treasury>,
    @InjectRepository(BankAccount)
    private readonly bankAccountRepository: Repository<BankAccount>,
  ) {}

  async subledgerAccounts(): Promise<SubledgerAccountsLookup> {
    const [settings, treasuries, banks, partyAccounts] = await Promise.all([
      this.settingsRepository.findOne({ where: {} }),
      this.treasuryRepository.find({ where: { isActive: true }, select: { id: true, name: true, accountId: true }, order: { name: 'ASC' } }),
      this.bankAccountRepository.find({ where: { isActive: true }, select: { id: true, bankName: true, accountName: true, accountId: true }, order: { bankName: 'ASC' } }),
      this.accountRepository.find({ where: { allowPosting: true }, select: { id: true, requiresEmployee: true, accountSubType: true } }),
    ]);
    const settingsInventory = new Set([settings?.rawMaterialInventoryAccountId, settings?.finishedGoodsInventoryAccountId].filter(Boolean));
    return {
      customerControlAccountId: settings?.customerControlAccountId ?? null,
      supplierControlAccountId: settings?.supplierControlAccountId ?? null,
      employeeAccountIds: partyAccounts.filter((a) => a.requiresEmployee).map((a) => a.id),
      inventoryAccountIds: partyAccounts
        .filter((a) => settingsInventory.has(a.id) || (a.accountSubType && INVENTORY_SUB_TYPES.includes(a.accountSubType)))
        .map((a) => a.id),
      treasuries: treasuries.map((t) => ({ id: t.id, name: t.name, accountId: t.accountId })),
      bankAccounts: banks.map((b) => ({ id: b.id, name: `${b.bankName} - ${b.accountName}`, accountId: b.accountId })),
    };
  }

  /**
   * Employees for pickers (invoice sales employee, managers…) with their default
   * commission rate: active ones, plus resigned / terminated ones until their exit
   * date has passed.
   * When `branchId` is given, returns employees serving that branch PLUS
   * employees with no branch (available to all branches).
   */
  async employees(branchId?: string): Promise<EmployeeLookupItem[]> {
    const qb = this.employeeRepository
      .createQueryBuilder('e')
      .where(`(e.isActive = 1 OR (e.employmentStatus IN ('resigned','terminated') AND e.exitDate >= CURDATE()))`);
    if (branchId) {
      qb.andWhere(
        `(EXISTS (SELECT 1 FROM employee_branches eb
                  WHERE eb.employee_id = e.id AND eb.branch_id = :br)
          OR NOT EXISTS (SELECT 1 FROM employee_branches ebx
                         WHERE ebx.employee_id = e.id))`,
        { br: branchId },
      );
    }
    const rows = await qb.orderBy('e.name', 'ASC').getMany();
    return rows.map((e) => ({
      id: e.id,
      name: e.name,
      nameEn: e.nameEn ?? null,
      code: e.code,
      commissionRate: e.commissionRate,
    }));
  }

  /** Active departments (HR). */
  /** Active leaf cost centers ("code - name"), with their type for grouping. */
  async costCenters(): Promise<(LookupItem & { type: string })[]> {
    const rows = await this.employeeRepository.manager.getRepository(CostCenter).find({
      where: { isActive: true, isHeader: false },
      select: { id: true, code: true, name: true, nameEn: true, type: true },
      order: { code: 'ASC' },
    });
    return rows.map((r) => ({ id: r.id, name: `${r.code} - ${r.name}`, nameEn: r.nameEn ? `${r.code} - ${r.nameEn}` : null, type: r.type }) as LookupItem & { type: string });
  }

  async departments(): Promise<LookupItem[]> {
    const rows = await this.employeeRepository.manager.getRepository(Department).find({ where: { isActive: true }, order: { code: 'ASC' } });
    return rows.map((r) => ({ id: r.id, name: r.name, nameEn: r.nameEn ?? null }) as LookupItem);
  }

  /** Active job grades ordered by level (HR). */
  async jobGrades(): Promise<LookupItem[]> {
    const rows = await this.employeeRepository.manager.getRepository(JobGrade).find({ where: { isActive: true }, order: { level: 'ASC', code: 'ASC' } });
    return rows.map((r) => ({ id: r.id, name: r.name, nameEn: r.nameEn ?? null }) as LookupItem);
  }

  /** System users (to link an employee to a login). */
  async users(): Promise<LookupItem[]> {
    const rows = await this.employeeRepository.manager.getRepository(User).find({
      select: { id: true, fullName: true, username: true },
      order: { fullName: 'ASC' },
    });
    return rows.map((r) => ({ id: r.id, name: `${r.fullName} (${r.username})` }));
  }

  /** Active products labelled `code - name` (for inventory/document lines). */
  /** `unitCost` (stock average, else cost price) drives estimated BOM costs in editors. */
  /** `code` + `barcode` ride along so product pickers can search by them (barcode scanner). */
  async products(): Promise<Array<LookupItem & { nameEn: string | null; unitCost: number; code: string; barcode: string | null }>> {
    const rows = await this.productRepository.find({
      where: { isActive: true },
      select: { id: true, code: true, name: true, nameEn: true, barcode: true },
      order: { code: 'ASC' },
    });
    const costs = await productUnitCosts(this.productRepository.manager);
    return rows.map((r) => ({
      id: r.id,
      name: `${r.code} - ${r.name}`,
      nameEn: r.nameEn ? `${r.code} - ${r.nameEn}` : null,
      unitCost: costs.get(r.id) ?? 0,
      code: r.code,
      barcode: r.barcode ?? null,
    }));
  }

  /** Code + mobile ride along so pickers can search by them (quick sale «check customer»). */
  async customers(): Promise<CustomerLookupItem[]> {
    const rows = await this.customerRepository.find({
      where: { isActive: true },
      select: { id: true, name: true , nameEn: true, code: true, mobile: true },
      order: { name: 'ASC' },
    });
    return rows.map((r) => ({ id: r.id, name: r.name , nameEn: r.nameEn ?? null, code: r.code, mobile: r.mobile ?? null }));
  }

  async suppliers(): Promise<LookupItem[]> {
    const rows = await this.supplierRepository.find({
      where: { isActive: true },
      select: { id: true, name: true , nameEn: true },
      order: { name: 'ASC' },
    });
    return rows.map((r) => ({ id: r.id, name: r.name , nameEn: r.nameEn ?? null }));
  }

  /** Active production stages, in their default order (product route / order editors). */
  /**
   * A manufactured product's plan for `quantity` units (read-only preview for the
   * sales invoice «مواصفات التصنيع»): its BOM at today's unit cost and its stage
   * route with the stage rates → the estimated in-house cost.
   */
  async manufacturingPlan(productId: string, quantity: number) {
    const manager = this.productRepository.manager;
    const r2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;
    const bom = await manager.getRepository(ProductComponent).find({ where: { parentProductId: productId } });
    const route = await manager.getRepository(ProductStage).find({ where: { productId }, order: { sequence: 'ASC' } });
    const ids = bom.map((c) => c.componentProductId);
    const products = ids.length ? await this.productRepository.find({ where: { id: In(ids) }, relations: { unit: true } }) : [];
    const byId = new Map(products.map((p) => [p.id, p]));
    const costs = await productUnitCosts(manager, ids);
    const masters = route.length ? await manager.getRepository(ManufacturingStage).find({ where: { id: In(route.map((s) => s.stageId)) }, withDeleted: true }) : [];
    const stageName = new Map(masters.map((s) => [s.id, s.name]));
    const components = bom.map((c) => {
      const perUnit = Number(c.quantity) || 0;
      const unitCost = costs.get(c.componentProductId) ?? 0;
      const p = byId.get(c.componentProductId);
      return {
        componentProductId: c.componentProductId,
        name: p ? `${p.code} - ${p.name}` : '—',
        unitName: p?.unit?.name ?? null,
        perUnit,
        quantity: Math.round(perUnit * quantity * 1000) / 1000,
        unitCost,
        total: r2(perUnit * quantity * unitCost),
      };
    });
    const stages = route.map((s) => ({
      stageId: s.stageId,
      name: stageName.get(s.stageId) ?? '—',
      sequence: s.sequence,
      unitWage: Number(s.unitWage) || 0,
      total: r2((Number(s.unitWage) || 0) * quantity),
      expectedDays: s.expectedDays ?? null,
    }));
    const componentsCost = r2(components.reduce((t, c) => t + c.total, 0));
    const wages = r2(stages.reduce((t, s) => t + s.total, 0));
    return { quantity, components, stages, componentsCost, wages, total: r2(componentsCost + wages) };
  }

  async manufacturingStages(): Promise<Array<LookupItem & { nameEn: string | null; defaultDays: number | null; defaultUnitWage: number | null }>> {
    const rows = await this.unitRepository.manager.getRepository(ManufacturingStage).find({
      where: { isActive: true },
      order: { sortOrder: 'ASC', name: 'ASC' },
    });
    return rows.map((r) => ({ id: r.id, name: r.name, nameEn: r.nameEn ?? null, defaultDays: r.defaultDays ?? null, defaultUnitWage: r.defaultUnitWage ?? null }));
  }

  async units(): Promise<LookupItem[]> {
    const rows = await this.unitRepository.find({
      where: { isActive: true },
      select: { id: true, name: true , nameEn: true },
      order: { name: 'ASC' },
    });
    return rows.map((r) => ({ id: r.id, name: r.name , nameEn: r.nameEn ?? null }));
  }

  async brands(): Promise<LookupItem[]> {
    const rows = await this.brandRepository.find({
      where: { isActive: true },
      select: { id: true, name: true , nameEn: true },
      order: { name: 'ASC' },
    });
    return rows.map((r) => ({ id: r.id, name: r.name , nameEn: r.nameEn ?? null }));
  }

  async productCategories(): Promise<LookupItem[]> {
    const rows = await this.categoryRepository.find({
      where: { isActive: true },
      select: { id: true, name: true , nameEn: true },
      order: { code: 'ASC' },
    });
    return rows.map((r) => ({ id: r.id, name: r.name , nameEn: r.nameEn ?? null }));
  }

  /** Active leaf accounts that can receive postings. */
  /** Active posting accounts; type + default cost center let forms ask for a center on revenue / expense lines. */
  async postingAccounts(): Promise<(LookupItem & { accountType: string; defaultCostCenterId: string | null })[]> {
    const rows = await this.accountRepository.find({
      where: { allowPosting: true, isActive: true },
      select: { id: true, accountCode: true, accountNameAr: true, accountNameEn: true, accountType: true, defaultCostCenterId: true },
      order: { accountCode: 'ASC' },
    });
    return rows.map((r) => ({
      id: r.id,
      name: `${r.accountCode} - ${r.accountNameAr}`,
      nameEn: r.accountNameEn ? `${r.accountCode} - ${r.accountNameEn}` : null,
      accountType: r.accountType,
      defaultCostCenterId: r.defaultCostCenterId ?? null,
    }));
  }

  /**
   * The accounts each product / category account override may take (inventory,
   * COGS, sales revenue) — the same rules the save enforces.
   */
  async productAccountOptions(): Promise<Record<string, LookupItem[]>> {
    const rows = await this.accountRepository.find({ where: { allowPosting: true, isActive: true, isHeader: false }, order: { accountCode: 'ASC' } });
    const out: Record<string, LookupItem[]> = {};
    for (const { key, rule } of PRODUCT_ACCOUNT_FIELDS) {
      out[key] = rows
        .filter((r) => accountFitsRule(r, rule))
        .map((r) => ({
          id: r.id,
          name: `${r.accountCode} - ${r.accountNameAr}`,
          nameEn: r.accountNameEn ? `${r.accountCode} - ${r.accountNameEn}` : null,
        }));
    }
    return out;
  }

  /** Active cash posting accounts (ASSET/CASH) — for treasury GL mapping. */
  cashAccounts(): Promise<LookupItem[]> {
    return this.classifiedAccounts(AccountType.ASSET, AccountSubType.CASH);
  }

  /** Active bank posting accounts (ASSET/BANK) — for bank-account GL mapping. */
  bankAccounts(): Promise<LookupItem[]> {
    return this.classifiedAccounts(AccountType.ASSET, AccountSubType.BANK);
  }

  private async classifiedAccounts(
    accountType: AccountType,
    accountSubType: AccountSubType,
  ): Promise<LookupItem[]> {
    const rows = await this.accountRepository.find({
      where: {
        allowPosting: true,
        isActive: true,
        isHeader: false,
        accountType,
        accountSubType,
      },
      select: { id: true, accountCode: true, accountNameAr: true, accountNameEn: true },
      order: { accountCode: 'ASC' },
    });
    return rows.map((r) => ({
      id: r.id,
      name: `${r.accountCode} - ${r.accountNameAr}`,
      nameEn: r.accountNameEn ? `${r.accountCode} - ${r.accountNameEn}` : null,
    }));
  }

  async roles(): Promise<LookupItem[]> {
    const rows = await this.roleRepository.find({
      where: { isActive: true },
      select: { id: true, name: true , nameEn: true },
      order: { name: 'ASC' },
    });
    return rows.map((r) => ({ id: r.id, name: r.name , nameEn: r.nameEn ?? null }));
  }

  async fiscalYears(): Promise<LookupItem[]> {
    const rows = await this.fiscalYearRepository.find({
      select: { id: true, name: true },
      order: { startDate: 'DESC' },
    });
    return rows.map((r) => ({ id: r.id, name: r.name }));
  }

  async branches(): Promise<LookupItem[]> {
    const rows = await this.branchRepository.find({
      where: { isActive: true },
      select: { id: true, name: true },
      order: { name: 'ASC' },
    });
    return rows.map((b) => ({ id: b.id, name: b.name }));
  }

  async warehouses(branchId?: string): Promise<WarehouseLookupItem[]> {
    const rows = await this.warehouseRepository.find({
      where: { isActive: true, ...(branchId ? { branchId } : {}) },
      select: { id: true, name: true, branchId: true },
      order: { name: 'ASC' },
    });
    return rows.map((w) => ({ id: w.id, name: w.name, branchId: w.branchId }));
  }

  warehouseTypes(): WarehouseTypeLookupItem[] {
    return Object.values(WarehouseType).map((value) => ({
      value,
      name: WAREHOUSE_TYPE_LABELS[value],
    }));
  }
}
