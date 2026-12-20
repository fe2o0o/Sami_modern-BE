import { applyCostCenters } from '../cost-center/cost-center.rules';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { BranchScope, applyBranchScope, isWithinBranchScope, resolveWriteBranch } from "../../common/utils/branch-scope.util";
import { Brackets, In, Repository } from 'typeorm';
import { Voucher } from './entities/voucher.entity';
import {
  VoucherPartyType,
  VoucherPaymentMethod,
  VoucherStatus,
  VoucherType,
} from './enums/voucher.enum';
import { CreateVoucherDto } from './dto/create-voucher.dto';
import { UpdateVoucherDto } from './dto/update-voucher.dto';
import { VoucherQueryDto } from './dto/voucher-query.dto';
import { Customer } from '../customer/entities/customer.entity';
import { Supplier } from '../supplier/entities/supplier.entity';
import { Treasury } from '../treasury/entities/treasury.entity';
import { BankAccount } from '../bank-account/entities/bank-account.entity';
import { Branch } from '../branch/entities/branch.entity';
import { AccountingPeriod } from '../accounting-period/entities/accounting-period.entity';
import { FiscalYear } from '../fiscal-year/entities/fiscal-year.entity';
import { User } from '../user/entities/user.entity';
import { ChartOfAccount } from '../chart-of-account/entities/chart-of-account.entity';
import { paginate } from '../../common/utils/pagination.util';
import { PaginatedResult } from '../../common/interfaces/api-response.interface';

export interface VoucherListItem {
  id: string;
  voucherNumber: string | null;
  type: VoucherType;
  voucherDate: string;
  partyId: string | null;
  partyName: string | null;
  paymentMethod: VoucherPaymentMethod;
  accountName: string | null;
  /** DIRECT only — the other party (supplier on a receipt, customer on a payment). */
  counterpartyId: string | null;
  counterpartyName: string | null;
  amount: number;
  status: VoucherStatus;
  reference: string | null;
  notes: string | null;
}

@Injectable()
export class VoucherService {
  constructor(
    @InjectRepository(Voucher)
    private readonly voucherRepository: Repository<Voucher>,
    @InjectRepository(Customer)
    private readonly customerRepository: Repository<Customer>,
    @InjectRepository(Supplier)
    private readonly supplierRepository: Repository<Supplier>,
    @InjectRepository(Treasury)
    private readonly treasuryRepository: Repository<Treasury>,
    @InjectRepository(BankAccount)
    private readonly bankRepository: Repository<BankAccount>,
    @InjectRepository(Branch)
    private readonly branchRepository: Repository<Branch>,
    @InjectRepository(AccountingPeriod)
    private readonly periodRepository: Repository<AccountingPeriod>,
    @InjectRepository(FiscalYear)
    private readonly fiscalYearRepository: Repository<FiscalYear>,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @InjectRepository(ChartOfAccount)
    private readonly accountRepository: Repository<ChartOfAccount>,
  ) {}

  // =========================================================
  // CREATE / UPDATE / DELETE (DRAFT only)
  // =========================================================
  async create(
    dto: CreateVoucherDto,
    actorId?: string,
    branchScope: BranchScope = null,
  ): Promise<Voucher> {
    const ref = await this.resolvePartyRef(dto.type, dto);
    await this.assertMethod(dto.paymentMethod, dto.treasuryId ?? null, dto.bankAccountId ?? null);
    const counter = await this.resolveCounterparty(dto.type, ref.partyType, dto.paymentMethod, dto.counterpartyId ?? null);
    await this.assertPeriod(dto.fiscalYearId, dto.accountingPeriodId);

    const voucher = this.voucherRepository.create({
      voucherNumber: null,
      type: dto.type,
      voucherDate: dto.voucherDate,
      partyType: ref.partyType,
      partyId: ref.partyId,
      accountId: ref.accountId,
      costCenterId: await this.resolveCostCenter(ref.partyType, ref.accountId, dto.costCenterId ?? null),
      partyName: ref.partyName,
      paymentMethod: dto.paymentMethod,
      treasuryId: dto.paymentMethod === VoucherPaymentMethod.TREASURY ? dto.treasuryId ?? null : null,
      bankAccountId: dto.paymentMethod === VoucherPaymentMethod.BANK ? dto.bankAccountId ?? null : null,
      counterpartyId: counter.id,
      counterpartyName: counter.name,
      amount: dto.amount,
      fiscalYearId: dto.fiscalYearId,
      accountingPeriodId: dto.accountingPeriodId,
      // A branch-restricted user's documents are forced onto their own branch.
      branchId: resolveWriteBranch(branchScope, dto.branchId),
      reference: dto.reference ?? null,
      notes: dto.notes ?? null,
      status: VoucherStatus.DRAFT,
      createdBy: actorId ?? null,
    });
    return this.voucherRepository.save(voucher);
  }

  async update(
    id: string,
    dto: UpdateVoucherDto,
    actorId?: string,
    branchScope: BranchScope = null,
  ): Promise<Voucher> {
    const voucher = await this.getEditableDraft(id, branchScope);

    if (dto.partyType !== undefined || dto.partyId !== undefined || dto.accountId !== undefined) {
      const ref = await this.resolvePartyRef(voucher.type, {
        partyType: dto.partyType ?? voucher.partyType,
        partyId: dto.partyId ?? voucher.partyId,
        accountId: dto.accountId ?? voucher.accountId,
      });
      voucher.partyType = ref.partyType;
      voucher.partyId = ref.partyId;
      voucher.accountId = ref.accountId;
      voucher.partyName = ref.partyName;
    }
    if (dto.costCenterId !== undefined || dto.partyType !== undefined || dto.accountId !== undefined) {
      voucher.costCenterId = await this.resolveCostCenter(
        voucher.partyType,
        voucher.accountId,
        dto.costCenterId !== undefined ? (dto.costCenterId ?? null) : voucher.costCenterId,
      );
    }
    if (dto.voucherDate) voucher.voucherDate = dto.voucherDate;
    if (dto.amount !== undefined) voucher.amount = dto.amount;
    if (dto.fiscalYearId) voucher.fiscalYearId = dto.fiscalYearId;
    if (dto.accountingPeriodId) voucher.accountingPeriodId = dto.accountingPeriodId;
    // A branch-restricted user cannot move a document to another branch.
    if (branchScope !== null) voucher.branchId = resolveWriteBranch(branchScope, voucher.branchId);
    else if (dto.branchId !== undefined) voucher.branchId = dto.branchId ?? null;
    if (dto.reference !== undefined) voucher.reference = dto.reference ?? null;
    if (dto.notes !== undefined) voucher.notes = dto.notes ?? null;

    if (dto.paymentMethod) {
      voucher.paymentMethod = dto.paymentMethod;
      voucher.treasuryId = dto.paymentMethod === VoucherPaymentMethod.TREASURY ? dto.treasuryId ?? null : null;
      voucher.bankAccountId = dto.paymentMethod === VoucherPaymentMethod.BANK ? dto.bankAccountId ?? null : null;
      voucher.counterpartyId = dto.paymentMethod === VoucherPaymentMethod.DIRECT ? dto.counterpartyId ?? null : null;
    } else {
      if (dto.treasuryId !== undefined && voucher.paymentMethod === VoucherPaymentMethod.TREASURY) {
        voucher.treasuryId = dto.treasuryId ?? null;
      }
      if (dto.bankAccountId !== undefined && voucher.paymentMethod === VoucherPaymentMethod.BANK) {
        voucher.bankAccountId = dto.bankAccountId ?? null;
      }
      if (dto.counterpartyId !== undefined && voucher.paymentMethod === VoucherPaymentMethod.DIRECT) {
        voucher.counterpartyId = dto.counterpartyId ?? null;
      }
    }
    await this.assertMethod(voucher.paymentMethod, voucher.treasuryId, voucher.bankAccountId);
    const counter = await this.resolveCounterparty(voucher.type, voucher.partyType, voucher.paymentMethod, voucher.counterpartyId);
    voucher.counterpartyId = counter.id;
    voucher.counterpartyName = counter.name;
    await this.assertPeriod(voucher.fiscalYearId, voucher.accountingPeriodId);

    voucher.updatedBy = actorId ?? null;
    return this.voucherRepository.save(voucher);
  }

  async remove(id: string, actorId?: string, branchScope: BranchScope = null): Promise<void> {
    await this.getEditableDraft(id, branchScope);
    await this.voucherRepository.update(id, { deletedBy: actorId ?? null });
    await this.voucherRepository.softDelete(id);
  }

  // =========================================================
  // READ
  // =========================================================
  /** Every list filter in one place — shared by `findAll` and `summary` so the cards always match the table. */
  private applyListFilters(
    qb: ReturnType<Repository<Voucher>['createQueryBuilder']>,
    query: VoucherQueryDto,
    branchScope: BranchScope,
  ): void {
    // Branch-restricted users only ever see their own branch's documents.
    applyBranchScope(qb, 'v.branchId', branchScope);
    if (query.search) {
      qb.andWhere(
        new Brackets((w) => {
          w.where('v.voucherNumber LIKE :s', { s: `%${query.search}%` })
            .orWhere('v.partyName LIKE :s', { s: `%${query.search}%` })
            .orWhere('v.counterpartyName LIKE :s', { s: `%${query.search}%` })
            .orWhere('v.reference LIKE :s', { s: `%${query.search}%` });
        }),
      );
    }
    if (query.type) qb.andWhere('v.type = :t', { t: query.type });
    // A direct transfer belongs to both parties' lists.
    if (query.partyId) qb.andWhere('(v.partyId = :pid OR v.counterpartyId = :pid)', { pid: query.partyId });
    if (query.customerId) {
      qb.andWhere('v.partyType = :cpt AND v.partyId = :cid', { cpt: VoucherPartyType.CUSTOMER, cid: query.customerId });
    }
    if (query.supplierId) {
      // The supplier's own vouchers, plus the direct transfers a customer paid to it.
      qb.andWhere('((v.partyType = :spt AND v.partyId = :sid) OR v.counterpartyId = :sid)', { spt: VoucherPartyType.SUPPLIER, sid: query.supplierId });
    }
    if (query.paymentMethod) qb.andWhere('v.paymentMethod = :pm', { pm: query.paymentMethod });
    if (query.status) qb.andWhere('v.status = :st', { st: query.status });
    if (query.fiscalYearId) qb.andWhere('v.fiscalYearId = :fy', { fy: query.fiscalYearId });
    if (query.branchId) qb.andWhere('v.branchId = :br', { br: query.branchId });
    if (query.dateFrom) qb.andWhere('v.voucherDate >= :df', { df: query.dateFrom });
    if (query.dateTo) qb.andWhere('v.voucherDate <= :dt', { dt: query.dateTo });
  }

  async summary(query: VoucherQueryDto, branchScope: BranchScope = null) {
    const qb = this.voucherRepository.createQueryBuilder('v');
    this.applyListFilters(qb, query, branchScope);
    const basis = query.status ?? VoucherStatus.POSTED;
    const sumWhere = (cond: string) =>
      `COALESCE(SUM(CASE WHEN v.status = :basis AND ${cond} THEN v.amount ELSE 0 END), 0)`;
    const raw = await qb
      .select('COUNT(*)', 'cnt')
      .addSelect(`SUM(CASE WHEN v.status = 'draft' THEN 1 ELSE 0 END)`, 'drafts')
      .addSelect(`SUM(CASE WHEN v.status = 'posted' THEN 1 ELSE 0 END)`, 'posted')
      .addSelect(`SUM(CASE WHEN v.status = 'reversed' THEN 1 ELSE 0 END)`, 'voided')
      .addSelect(`SUM(CASE WHEN v.status = :basis AND v.type = 'receipt' THEN 1 ELSE 0 END)`, 'receiptCnt')
      .addSelect(`SUM(CASE WHEN v.status = :basis AND v.type = 'payment' THEN 1 ELSE 0 END)`, 'paymentCnt')
      // Receipts / payments are cash movements; a direct transfer never touched
      // the treasury or bank, so it is reported on its own.
      .addSelect(sumWhere(`v.type = 'receipt' AND v.paymentMethod <> 'direct'`), 'receipts')
      .addSelect(sumWhere(`v.type = 'payment' AND v.paymentMethod <> 'direct'`), 'payments')
      .addSelect(sumWhere(`v.paymentMethod = 'direct'`), 'direct')
      .addSelect(`SUM(CASE WHEN v.status = :basis AND v.paymentMethod = 'direct' THEN 1 ELSE 0 END)`, 'directCnt')
      .addSelect(sumWhere(`v.type = 'receipt' AND v.paymentMethod = 'treasury'`), 'treasuryIn')
      .addSelect(sumWhere(`v.type = 'payment' AND v.paymentMethod = 'treasury'`), 'treasuryOut')
      .addSelect(sumWhere(`v.type = 'receipt' AND v.paymentMethod = 'bank'`), 'bankIn')
      .addSelect(sumWhere(`v.type = 'payment' AND v.paymentMethod = 'bank'`), 'bankOut')
      .setParameter('basis', basis)
      .getRawOne<Record<string, string | null>>();
    const n = (k: string) => Number(raw?.[k] ?? 0) || 0;
    const r2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;
    const receipts = r2(n('receipts'));
    const payments = r2(n('payments'));
    const treasuryIn = r2(n('treasuryIn'));
    const treasuryOut = r2(n('treasuryOut'));
    const bankIn = r2(n('bankIn'));
    const bankOut = r2(n('bankOut'));
    return {
      basis,
      count: n('cnt'),
      draftCount: n('drafts'),
      postedCount: n('posted'),
      voidedCount: n('voided'),
      receiptCount: n('receiptCnt'),
      paymentCount: n('paymentCnt'),
      receiptsAmount: receipts,
      paymentsAmount: payments,
      netAmount: r2(receipts - payments),
      treasuryReceipts: treasuryIn,
      treasuryPayments: treasuryOut,
      treasuryNet: r2(treasuryIn - treasuryOut),
      bankReceipts: bankIn,
      bankPayments: bankOut,
      bankNet: r2(bankIn - bankOut),
      directCount: n('directCnt'),
      directAmount: r2(n('direct')),
    };
  }

  async findAll(
    query: VoucherQueryDto,
    branchScope: BranchScope = null,
  ): Promise<PaginatedResult<VoucherListItem>> {
    const qb = this.voucherRepository.createQueryBuilder('v');
    this.applyListFilters(qb, query, branchScope);

    qb.orderBy('v.voucherDate', 'DESC').addOrderBy('v.createdAt', 'DESC')
      .skip(query.skip).take(query.perPage);

    const [items, total] = await qb.getManyAndCount();
    const accountNames = await this.methodNames(items);
    const rows: VoucherListItem[] = items.map((v) => ({
      id: v.id,
      voucherNumber: v.voucherNumber,
      type: v.type,
      voucherDate: v.voucherDate,
      partyId: v.partyId,
      partyName: v.partyName,
      paymentMethod: v.paymentMethod,
      accountName: accountNames.get(v.id) ?? null,
      counterpartyId: v.counterpartyId,
      counterpartyName: v.counterpartyName,
      amount: v.amount,
      status: v.status,
      reference: v.reference,
      notes: v.notes,
    }));
    return paginate(rows, total, query.page, query.perPage);
  }

  async findOne(id: string, branchScope: BranchScope = null): Promise<Voucher> {
    const voucher = await this.voucherRepository.findOne({ where: { id } });
    if (!voucher || !isWithinBranchScope(voucher.branchId, branchScope)) {
      throw new NotFoundException('لم يتم العثور على السند');
    }
    return voucher;
  }

  async findOneDetailed(id: string, branchScope: BranchScope = null): Promise<Record<string, unknown>> {
    const v = await this.findOne(id, branchScope);
    const [treasury, bank, branch, fiscalYear, period, users] = await Promise.all([
      v.treasuryId ? this.treasuryRepository.findOne({ where: { id: v.treasuryId } }) : null,
      v.bankAccountId ? this.bankRepository.findOne({ where: { id: v.bankAccountId } }) : null,
      v.branchId ? this.branchRepository.findOne({ where: { id: v.branchId } }) : null,
      this.fiscalYearRepository.findOne({ where: { id: v.fiscalYearId } }),
      this.periodRepository.findOne({ where: { id: v.accountingPeriodId } }),
      this.userNames([v.createdBy, v.postedBy, v.reversedBy]),
    ]);
    return {
      ...v,
      accountName: treasury?.name ?? (bank ? `${bank.bankName} - ${bank.accountName}` : v.counterpartyName),
      branchName: branch?.name ?? null,
      fiscalYearName: fiscalYear?.name ?? null,
      accountingPeriodName: period?.name ?? null,
      createdByName: users.get(v.createdBy ?? '') ?? null,
      postedByName: users.get(v.postedBy ?? '') ?? null,
      reversedByName: users.get(v.reversedBy ?? '') ?? null,
    };
  }

  // =========================================================
  // HELPERS
  // =========================================================
  private async getEditableDraft(id: string, branchScope: BranchScope = null): Promise<Voucher> {
    const voucher = await this.findOne(id, branchScope);
    if (voucher.status !== VoucherStatus.DRAFT) {
      throw new BadRequestException('لا يمكن تعديل أو حذف سند مُرحّل — استخدم العكس');
    }
    if (voucher.sourceType) {
      throw new BadRequestException('هذا السند ناتج عن مستند آخر — يُعدَّل من المستند نفسه');
    }
    return voucher;
  }

  /**
   * Resolve + validate the voucher's counterpart. Defaults partyType from the
   * voucher type (receipt→customer, payment→supplier). For ACCOUNT it validates
   * a postable GL account; a customer or supplier works on either voucher type
   * (receipt from a supplier / payment to a customer = refunds).
   */
  /** Only an ACCOUNT voucher carries a center, and only on a revenue / expense account. */
  private async resolveCostCenter(partyType: VoucherPartyType, accountId: string | null, costCenterId: string | null): Promise<string | null> {
    if (partyType !== VoucherPartyType.ACCOUNT || !accountId) return null;
    const [line] = await applyCostCenters([{ accountId, costCenterId }], this.voucherRepository.manager, { manual: true });
    return line.costCenterId ?? null;
  }

  private async resolvePartyRef(
    type: VoucherType,
    dto: { partyType?: VoucherPartyType | null; partyId?: string | null; accountId?: string | null },
  ): Promise<{ partyType: VoucherPartyType; partyId: string | null; accountId: string | null; partyName: string }> {
    const partyType =
      dto.partyType ?? (type === VoucherType.RECEIPT ? VoucherPartyType.CUSTOMER : VoucherPartyType.SUPPLIER);

    if (partyType === VoucherPartyType.ACCOUNT) {
      if (!dto.accountId) throw new BadRequestException('يجب اختيار الحساب');
      const acc = await this.accountRepository.findOne({ where: { id: dto.accountId } });
      if (!acc) throw new NotFoundException('الحساب غير موجود');
      if (!acc.allowPosting || !acc.isActive) {
        throw new BadRequestException('الحساب غير قابل للترحيل عليه أو غير نشط');
      }
      return { partyType, partyId: null, accountId: acc.id, partyName: `${acc.accountCode} - ${acc.accountNameAr}` };
    }

    if (!dto.partyId) throw new BadRequestException('يجب اختيار الطرف');
    const partyName = await this.assertParty(partyType, dto.partyId);
    return { partyType, partyId: dto.partyId, accountId: null, partyName };
  }

  /** Validate the customer / supplier exists; return its name. */
  private async assertParty(partyType: VoucherPartyType, partyId: string): Promise<string> {
    if (partyType === VoucherPartyType.CUSTOMER) {
      const c = await this.customerRepository.findOne({ where: { id: partyId } });
      if (!c) throw new NotFoundException('العميل غير موجود');
      return c.name;
    }
    const s = await this.supplierRepository.findOne({ where: { id: partyId } });
    if (!s) throw new NotFoundException('المورّد غير موجود');
    return s.name;
  }

  /**
   * DIRECT: a receipt from a customer who paid a supplier straight away — the
   * counterparty is that supplier. Other methods: none.
   */
  private async resolveCounterparty(
    type: VoucherType,
    partyType: VoucherPartyType,
    method: VoucherPaymentMethod,
    counterpartyId: string | null,
  ): Promise<{ id: string | null; name: string | null }> {
    if (method !== VoucherPaymentMethod.DIRECT) return { id: null, name: null };
    if (type !== VoucherType.RECEIPT || partyType !== VoucherPartyType.CUSTOMER) {
      throw new BadRequestException('التحويل المباشر يكون في سند قبض من عميل فقط');
    }
    if (!counterpartyId) throw new BadRequestException('يجب اختيار المورّد المحوَّل إليه');
    const s = await this.supplierRepository.findOne({ where: { id: counterpartyId } });
    if (!s) throw new NotFoundException('المورّد غير موجود');
    return { id: s.id, name: s.name };
  }

  private async assertMethod(
    method: VoucherPaymentMethod,
    treasuryId: string | null,
    bankAccountId: string | null,
  ): Promise<void> {
    if (method === VoucherPaymentMethod.DIRECT) return;
    if (method === VoucherPaymentMethod.TREASURY) {
      if (!treasuryId) throw new BadRequestException('يجب اختيار الخزينة');
      const t = await this.treasuryRepository.findOne({ where: { id: treasuryId } });
      if (!t) throw new NotFoundException('الخزينة غير موجودة');
    } else {
      if (!bankAccountId) throw new BadRequestException('يجب اختيار الحساب البنكي');
      const b = await this.bankRepository.findOne({ where: { id: bankAccountId } });
      if (!b) throw new NotFoundException('الحساب البنكي غير موجود');
    }
  }

  private async assertPeriod(fiscalYearId: string, periodId: string): Promise<void> {
    const period = await this.periodRepository.findOne({ where: { id: periodId } });
    if (!period) throw new NotFoundException('الفترة المحاسبية غير موجودة');
    if (period.fiscalYearId !== fiscalYearId) {
      throw new BadRequestException('الفترة المحاسبية لا تتبع السنة المالية المختارة');
    }
  }

  private async methodNames(items: Voucher[]): Promise<Map<string, string>> {
    const treasuryIds = items.map((v) => v.treasuryId).filter((x): x is string => !!x);
    const bankIds = items.map((v) => v.bankAccountId).filter((x): x is string => !!x);
    const [treasuries, banks] = await Promise.all([
      treasuryIds.length ? this.treasuryRepository.find({ where: { id: In(treasuryIds) } }) : [],
      bankIds.length ? this.bankRepository.find({ where: { id: In(bankIds) } }) : [],
    ]);
    const tById = new Map(treasuries.map((t): [string, string] => [t.id, t.name]));
    const bById = new Map(banks.map((b): [string, string] => [b.id, `${b.bankName} - ${b.accountName}`]));
    const result = new Map<string, string>();
    for (const v of items) {
      if (v.treasuryId) result.set(v.id, tById.get(v.treasuryId) ?? '');
      else if (v.bankAccountId) result.set(v.id, bById.get(v.bankAccountId) ?? '');
      else if (v.counterpartyName) result.set(v.id, v.counterpartyName);
    }
    return result;
  }

  private async userNames(ids: Array<string | null | undefined>): Promise<Map<string, string>> {
    const unique = [...new Set(ids.filter((v): v is string => !!v))];
    if (!unique.length) return new Map();
    const users = await this.userRepository.find({ where: { id: In(unique) } });
    return new Map(users.map((u): [string, string] => [u.id, u.fullName]));
  }
}
