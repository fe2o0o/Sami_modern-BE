import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { BranchScope } from '../../common/utils/branch-scope.util';
import { businessToday } from '../../common/utils/business-date.util';
import { FinancialCenterQueryDto } from './dto/financial-center-query.dto';
import { FcWindow, FinancialCenterLedgerService } from './financial-center-ledger.service';
import {
  AgingBuckets,
  EPS,
  PartyMovement,
  PartyRisk,
  bucketEnd,
  bucketKey,
  bucketKeys,
  changePct,
  dueWindows,
  emptyAging,
  movementKind,
  partyPosition,
  partyRisk,
  round2,
} from './financial-center-math';

export type PartyKind = 'customer' | 'supplier';

interface PartyRowRaw {
  id: string;
  pid: string;
  d: string;
  type: string;
  st: string | null;
  sid: string | null;
  debit: string;
  credit: string;
  br: string | null;
}

interface CashAccount {
  id: string;
  kind: 'treasury' | 'bank';
  code: string;
  name: string;
  branchId: string | null;
  branchName: string | null;
  isActive: boolean;
}

/** Subledger row type → the cash-flow category it belongs to (reversals follow their source). */
const REVERSAL_SOURCE_CATEGORY: Record<string, string> = {
  receipt_voucher: 'receipt',
  payment_voucher: 'payment',
  sales_invoice: 'cash_sale',
  sales_return: 'cash_sale_return',
  purchase_invoice: 'cash_purchase',
  purchase_return: 'cash_purchase_return',
  cash_transfer: 'transfer',
  bank_transfer: 'transfer',
  opening_balance: 'opening_balance',
  opening_balance_reversal: 'opening_balance',
};
const TRANSFER_TYPES = new Set(['transfer_in', 'transfer_out', 'transfer']);

/**
 * Cash & liquidity and receivables & payables sections. These read the
 * operational SUBLEDGERS, which reconcile with the control accounts:
 *  - cash: treasury_transactions + bank_transactions (debit = money in)
 *  - receivables: customer_transactions (debit = the customer owes more)
 *  - payables: supplier_transactions (credit = we owe more)
 * The general ledger cannot be used per party/treasury: its lines do not
 * reliably carry customerId / treasuryId. Branch: a treasury's own branch; a
 * bank account linked to the branch (or to none = shared); a party movement's
 * source document (invoice, return, voucher, manufacturing order, opening).
 */
@Injectable()
export class FinancialCenterLiquidityService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly ledger: FinancialCenterLedgerService,
  ) {}

  // =========================================================
  // CASH & LIQUIDITY
  // =========================================================
  async liquidity(q: FinancialCenterQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    const accounts = await this.cashAccounts(q.branchId, scope);
    const tIds = accounts.filter((a) => a.kind === 'treasury').map((a) => a.id);
    const bIds = accounts.filter((a) => a.kind === 'bank').map((a) => a.id);
    const [txns, receivables, payables, recent] = await Promise.all([
      this.cashTxns(tIds, bIds, w.to),
      this.parties('customer', q, scope, w),
      this.parties('supplier', q, scope, w),
      this.recentVouchers(q.branchId, scope, w),
    ]);

    const byAccount = new Map<string, { opening: number; inflow: number; outflow: number; closing: number; prevClosing: number }>();
    for (const a of accounts) byAccount.set(`${a.kind}:${a.id}`, { opening: 0, inflow: 0, outflow: 0, closing: 0, prevClosing: 0 });

    const flows = { opening: 0, inflows: 0, outflows: 0, transfersIn: 0, transfersOut: 0 };
    const prevFlows = { inflows: 0, outflows: 0, transfersIn: 0, transfersOut: 0 };
    const byType = new Map<string, { inflow: number; outflow: number }>();
    const byBucket = new Map<string, { inflow: number; outflow: number; transfersIn: number; transfersOut: number }>();
    const byBranch = new Map<string, { inflow: number; outflow: number; transfersIn: number; transfersOut: number }>();
    const transferRows: { date: string; kind: string; accountName: string; sourceNumber: string | null; inflow: number; outflow: number; description: string | null }[] = [];
    const accountInfo = new Map(accounts.map((a) => [`${a.kind}:${a.id}`, a]));

    /** in/out amounts of a row in its category (a reversal reduces the side it cancels). */
    const split = (t: (typeof txns)[number]) => {
      const category = t.type === 'reversal' ? REVERSAL_SOURCE_CATEGORY[t.sourceType ?? ''] ?? 'adjustment' : t.type;
      const isReversal = t.type === 'reversal';
      return { category, inflow: isReversal ? -t.credit : t.debit, outflow: isReversal ? -t.debit : t.credit };
    };

    for (const t of txns) {
      const key = `${t.kind}:${t.accountId}`;
      const acc = byAccount.get(key);
      if (!acc) continue;
      const net = t.debit - t.credit;
      acc.closing += net;
      if (w.compare && t.date <= w.compare.to) acc.prevClosing += net;
      if (t.date < w.from) {
        acc.opening += net;
        flows.opening += net;
      }
      const { category, inflow, outflow } = split(t);
      const isTransfer = TRANSFER_TYPES.has(category);

      if (w.compare && t.date >= w.compare.from && t.date <= w.compare.to && category !== 'opening_balance') {
        if (isTransfer) {
          prevFlows.transfersIn += inflow;
          prevFlows.transfersOut += outflow;
        } else {
          prevFlows.inflows += inflow;
          prevFlows.outflows += outflow;
        }
      }
      if (t.date < w.from) continue;
      // An opening balance dated inside the window is a starting balance, not a cash flow.
      if (category === 'opening_balance') {
        acc.opening += net;
        flows.opening += net;
        continue;
      }
      acc.inflow += t.debit;
      acc.outflow += t.credit;
      const bk = bucketKey(t.date, w.bucket);
      const b = byBucket.get(bk) ?? { inflow: 0, outflow: 0, transfersIn: 0, transfersOut: 0 };
      const info = accountInfo.get(key)!;
      const brKey = info.kind === 'bank' ? '__bank' : info.branchId ?? '';
      const br = byBranch.get(brKey) ?? { inflow: 0, outflow: 0, transfersIn: 0, transfersOut: 0 };
      if (isTransfer) {
        flows.transfersIn += inflow;
        flows.transfersOut += outflow;
        b.transfersIn += inflow;
        b.transfersOut += outflow;
        br.transfersIn += inflow;
        br.transfersOut += outflow;
        transferRows.push({ date: t.date, kind: t.kind, accountName: info.name, sourceNumber: t.sourceNumber, inflow: round2(t.debit), outflow: round2(t.credit), description: t.description });
      } else {
        flows.inflows += inflow;
        flows.outflows += outflow;
        b.inflow += inflow;
        b.outflow += outflow;
        br.inflow += inflow;
        br.outflow += outflow;
        const ty = byType.get(category) ?? { inflow: 0, outflow: 0 };
        ty.inflow += inflow;
        ty.outflow += outflow;
        byType.set(category, ty);
      }
      byBucket.set(bk, b);
      byBranch.set(brKey, br);
    }

    const sumKind = (kind: 'treasury' | 'bank', field: 'closing' | 'prevClosing') =>
      round2(accounts.filter((a) => a.kind === kind).reduce((s, a) => s + byAccount.get(`${a.kind}:${a.id}`)![field], 0));
    const cash = sumKind('treasury', 'closing');
    const bank = sumKind('bank', 'closing');
    const closing = round2(cash + bank);
    const net = round2(flows.inflows - flows.outflows + flows.transfersIn - flows.transfersOut);

    let running = flows.opening;
    const trend = bucketKeys(w.from, w.to, w.bucket).map((key) => {
      const b = byBucket.get(key) ?? { inflow: 0, outflow: 0, transfersIn: 0, transfersOut: 0 };
      const bucketNet = b.inflow - b.outflow + b.transfersIn - b.transfersOut;
      running += bucketNet;
      return { bucket: key, date: bucketEnd(key, w.bucket, w.to), inflow: round2(b.inflow), outflow: round2(b.outflow), transfers: round2(b.transfersIn - b.transfersOut), net: round2(bucketNet), balance: round2(running) };
    });

    const branchNames = new Map(accounts.filter((a) => a.branchId).map((a) => [a.branchId!, a.branchName ?? '—']));
    const recv = receivables.summary;
    const pay = payables.summary;

    return {
      asOf: w.to,
      period: { from: w.from, to: w.to },
      compare: w.compare,
      bucket: w.bucket,
      balances: {
        cash,
        bank,
        total: closing,
        previous: w.compare ? { cash: sumKind('treasury', 'prevClosing'), bank: sumKind('bank', 'prevClosing'), total: round2(sumKind('treasury', 'prevClosing') + sumKind('bank', 'prevClosing')) } : null,
      },
      accounts: accounts
        .map((a) => {
          const v = byAccount.get(`${a.kind}:${a.id}`)!;
          return { ...a, opening: round2(v.opening), inflow: round2(v.inflow), outflow: round2(v.outflow), closing: round2(v.closing) };
        })
        .filter((a) => a.isActive || Math.abs(a.closing) >= EPS || Math.abs(a.inflow) + Math.abs(a.outflow) >= EPS)
        .sort((x, y) => y.closing - x.closing),
      flows: {
        opening: round2(flows.opening),
        inflows: round2(flows.inflows),
        outflows: round2(flows.outflows),
        transfersIn: round2(flows.transfersIn),
        transfersOut: round2(flows.transfersOut),
        net,
        closing,
        /** opening + net must equal the closing balance; false means the subledger and the window disagree. */
        reconciles: Math.abs(round2(flows.opening + net) - closing) < EPS,
        previous: w.compare
          ? { inflows: round2(prevFlows.inflows), outflows: round2(prevFlows.outflows), net: round2(prevFlows.inflows - prevFlows.outflows + prevFlows.transfersIn - prevFlows.transfersOut) }
          : null,
      },
      byType: [...byType.entries()].map(([type, v]) => ({ type, inflow: round2(v.inflow), outflow: round2(v.outflow) })).sort((a, b) => b.inflow + b.outflow - (a.inflow + a.outflow)),
      trend,
      byBranch: [...byBranch.entries()]
        .map(([id, v]) => ({
          branchId: id && id !== '__bank' ? id : null,
          branchName: id === '__bank' ? 'حسابات بنكية مشتركة' : id ? branchNames.get(id) ?? '—' : 'بدون فرع',
          shared: id === '__bank',
          inflow: round2(v.inflow),
          outflow: round2(v.outflow),
          transfers: round2(v.transfersIn - v.transfersOut),
          net: round2(v.inflow - v.outflow + v.transfersIn - v.transfersOut),
        }))
        .sort((a, b) => b.inflow - a.inflow),
      recentReceipts: recent.receipts,
      recentPayments: recent.payments,
      transfers: transferRows.sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, 10),
      expected: {
        incoming: recv.dueWindows,
        outgoing: pay.dueWindows,
        net30: round2(recv.dueWindows.d0_30 - pay.dueWindows.d0_30),
        net60: round2(recv.dueWindows.d0_30 + recv.dueWindows.d31_60 - pay.dueWindows.d0_30 - pay.dueWindows.d31_60),
        net90: round2(
          recv.dueWindows.d0_30 + recv.dueWindows.d31_60 + recv.dueWindows.d61_90 - pay.dueWindows.d0_30 - pay.dueWindows.d31_60 - pay.dueWindows.d61_90,
        ),
      },
    };
  }

  // =========================================================
  // RECEIVABLES & PAYABLES
  // =========================================================
  async receivablesPayables(q: FinancialCenterQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    const [receivables, payables] = await Promise.all([this.parties('customer', q, scope, w), this.parties('supplier', q, scope, w)]);
    return { asOf: w.to, period: { from: w.from, to: w.to }, compare: w.compare, bucket: w.bucket, receivables, payables };
  }

  /** The customer side alone (receivables of the sales dashboard) — same rules as the Financial Center. */
  async customerReceivables(q: FinancialCenterQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    return { window: w, side: await this.parties('customer', q, scope, w) };
  }

  /** The supplier side alone (payables of the purchase dashboard) — every supplier with a balance, same rules as the Financial Center. */
  async supplierPayables(q: FinancialCenterQueryDto, scope: BranchScope) {
    const w = this.ledger.window(q);
    return { window: w, side: await this.parties('supplier', q, scope, w, Number.POSITIVE_INFINITY) };
  }

  /**
   * FIFO position of each given customer today, over ALL their movements (a
   * receipt settles the customer's oldest open charge, whatever its branch) —
   * gives each invoice's still-open amount (`openItems[].sourceId`).
   */
  customerPositions(customerIds: string[], asOf: string = businessToday()) {
    return this.partyPositions('customer', customerIds, asOf);
  }

  /**
   * FIFO position of each given customer or supplier at `asOf`, over all their
   * movements. Amounts are what the party owes us (customer) or we owe them
   * (supplier) — so for both a charge is positive and a payment negative.
   */
  async partyPositions(kind: PartyKind, ids: string[], asOf: string = businessToday()) {
    const out = new Map<string, ReturnType<typeof partyPosition>>();
    if (!ids.length) return out;
    const table = kind === 'customer' ? 'customer_transactions' : 'supplier_transactions';
    const col = kind === 'customer' ? 'customer_id' : 'supplier_id';
    const rows: PartyRowRaw[] = await this.dataSource.query(
      `SELECT t.id, t.${col} pid, DATE_FORMAT(t.transaction_date,'%Y-%m-%d') d, t.type, t.source_type st, t.source_id sid, t.debit, t.credit, NULL br
         FROM ${table} t
        WHERE t.deleted_at IS NULL AND t.transaction_date <= ? AND t.${col} IN (?)`,
      [asOf, ids],
    );
    const byParty = new Map<string, PartyMovement[]>();
    for (const r of rows) {
      const amount = kind === 'customer' ? Number(r.debit) - Number(r.credit) : Number(r.credit) - Number(r.debit);
      const m: PartyMovement = { date: r.d, type: r.type, sourceType: r.st, sourceId: r.sid, rowId: r.id, amount };
      byParty.set(r.pid, [...(byParty.get(r.pid) ?? []), m]);
    }
    const meta = await this.partyMeta(kind, [...byParty.keys()]);
    for (const [id, movements] of byParty) out.set(id, partyPosition(movements, asOf, meta.get(id)?.paymentTerms ?? null));
    return out;
  }

  /** Balances, aging, trend and per-party rows for customers or suppliers. */
  private async parties(kind: PartyKind, q: FinancialCenterQueryDto, scope: BranchScope, w: FcWindow, limit = 100) {
    const rows = await this.partyRows(kind, w.to);
    const today = businessToday();
    const agingDate = w.to < today ? w.to : today;
    const inScope = (br: string | null) => {
      if (q.branchId && br !== q.branchId) return false;
      if (scope === null) return true;
      return br !== null && scope.includes(br);
    };
    const sign = (r: PartyRowRaw) => (kind === 'customer' ? Number(r.debit) - Number(r.credit) : Number(r.credit) - Number(r.debit));

    const byParty = new Map<string, PartyMovement[]>();
    let settledInPeriod = 0;
    let settledInCompare = 0;
    const deltasByDate: { date: string; amount: number }[] = [];
    for (const r of rows) {
      if (!inScope(r.br)) continue;
      const amount = sign(r);
      const m: PartyMovement = { date: r.d, type: r.type, sourceType: r.st, sourceId: r.sid, rowId: r.id, amount };
      byParty.set(r.pid, [...(byParty.get(r.pid) ?? []), m]);
      deltasByDate.push({ date: r.d, amount });
      if (movementKind(r.type, r.st) === 'payment') {
        if (r.d >= w.from && r.d <= w.to) settledInPeriod -= amount;
        if (w.compare && r.d >= w.compare.from && r.d <= w.compare.to) settledInCompare -= amount;
      }
    }

    const ids = [...byParty.keys()];
    const meta = await this.partyMeta(kind, ids);
    const aging = emptyAging();
    let total = 0;
    let positive = 0;
    let creditBalances = 0;
    let overdue = 0;
    let previousTotal = 0;
    const windows = { d0_30: 0, d31_60: 0, d61_90: 0, beyond90: 0, overdue: 0 };
    const partyRows: {
      id: string;
      name: string;
      code: string | null;
      paymentTerms: number | null;
      creditLimit: number;
      charges: number;
      payments: number;
      returns: number;
      outstanding: number;
      overdue: number;
      aging: AgingBuckets;
      oldestDueDate: string | null;
      daysOverdue: number;
      nextDueDate: string | null;
      nextDueAmount: number;
      risk: PartyRisk;
    }[] = [];

    for (const id of ids) {
      const movements = byParty.get(id)!;
      const info = meta.get(id);
      const p = partyPosition(movements, w.to, info?.paymentTerms ?? null, agingDate);
      total += p.outstanding;
      if (w.compare) previousTotal += movements.filter((m) => m.date <= w.compare!.to).reduce((s, m) => s + m.amount, 0);
      if (p.outstanding < -EPS) {
        creditBalances += p.outstanding;
        continue;
      }
      if (p.outstanding < EPS) continue;
      positive += p.outstanding;
      overdue += p.overdue;
      for (const k of Object.keys(aging) as (keyof AgingBuckets)[]) aging[k] = round2(aging[k] + p.aging[k]);
      const dw = dueWindows(p.openItems, agingDate);
      for (const k of Object.keys(windows) as (keyof typeof windows)[]) windows[k] = round2(windows[k] + dw[k]);
      const upcoming = p.openItems.filter((i) => i.daysOverdue === 0).sort((a, b) => (a.dueDate < b.dueDate ? -1 : 1));
      const nextDue = upcoming[0]?.dueDate ?? null;
      partyRows.push({
        id,
        name: info?.name ?? '—',
        code: info?.code ?? null,
        paymentTerms: info?.paymentTerms ?? null,
        creditLimit: info?.creditLimit ?? 0,
        charges: p.charges,
        payments: p.payments,
        returns: p.returns,
        outstanding: p.outstanding,
        overdue: p.overdue,
        aging: p.aging,
        oldestDueDate: p.oldestDueDate,
        daysOverdue: p.maxDaysOverdue,
        nextDueDate: nextDue,
        nextDueAmount: round2(upcoming.filter((i) => i.dueDate === nextDue).reduce((s, i) => s + i.amount, 0)),
        risk: partyRisk(p, kind === 'customer' ? info?.creditLimit ?? 0 : 0),
      });
    }

    // Balance trend: the outstanding total at the end of every bucket.
    deltasByDate.sort((a, b) => (a.date < b.date ? -1 : 1));
    let i = 0;
    let runningBalance = 0;
    const trend = bucketKeys(w.from, w.to, w.bucket).map((key) => {
      const end = bucketEnd(key, w.bucket, w.to);
      while (i < deltasByDate.length && deltasByDate[i].date <= end) runningBalance += deltasByDate[i++].amount;
      return { bucket: key, date: end, balance: round2(runningBalance) };
    });

    total = round2(total);
    return {
      agingDate,
      summary: {
        /** Net of every party balance — equals the control account (credit balances included). */
        total,
        /** Parties that owe / are owed (positive balances only) — what the aging covers. */
        openBalance: round2(positive),
        /** Advances / overpayments (negative balances) — reduce the net total. */
        creditBalances: round2(creditBalances),
        overdue: round2(overdue),
        notDue: round2(aging.current),
        overduePct: positive > EPS ? round2((overdue / positive) * 100) : null,
        settled: round2(settledInPeriod),
        previousSettled: w.compare ? round2(settledInCompare) : null,
        previousTotal: w.compare ? round2(previousTotal) : null,
        changePct: w.compare ? changePct(total, previousTotal) : null,
        partiesWithBalance: partyRows.length,
        overdueParties: partyRows.filter((p) => p.overdue > EPS).length,
        dueWindows: windows,
      },
      aging,
      trend,
      parties: partyRows.sort((a, b) => b.outstanding - a.outstanding).slice(0, limit),
    };
  }

  // =========================================================
  // DATA ACCESS
  // =========================================================
  private async partyRows(kind: PartyKind, asOf: string): Promise<PartyRowRaw[]> {
    const sql =
      kind === 'customer'
        ? `SELECT t.id, t.customer_id pid, DATE_FORMAT(t.transaction_date,'%Y-%m-%d') d, t.type, t.source_type st, t.source_id sid, t.debit, t.credit,
                  COALESCE(si.branch_id, sr.branch_id, v.branch_id, ob.branch_id) br
             FROM customer_transactions t
             LEFT JOIN sales_invoices si ON t.source_type = 'sales_invoice' AND si.id = t.source_id
             LEFT JOIN sales_returns sr ON t.source_type = 'sales_return' AND sr.id = t.source_id
             LEFT JOIN vouchers v ON t.source_type IN ('receipt_voucher','payment_voucher') AND v.id = t.source_id
             LEFT JOIN opening_balances ob ON t.source_type IN ('opening_balance','opening_balance_reversal') AND ob.id = t.source_id
            WHERE t.deleted_at IS NULL AND t.transaction_date <= ?`
        : `SELECT t.id, t.supplier_id pid, DATE_FORMAT(t.transaction_date,'%Y-%m-%d') d, t.type, t.source_type st, t.source_id sid, t.debit, t.credit,
                  COALESCE(pi.branch_id, pr.branch_id, v.branch_id, mo.branch_id, ob.branch_id) br
             FROM supplier_transactions t
             LEFT JOIN purchase_invoices pi ON t.source_type = 'purchase_invoice' AND pi.id = t.source_id
             LEFT JOIN purchase_returns pr ON t.source_type = 'purchase_return' AND pr.id = t.source_id
             LEFT JOIN vouchers v ON t.source_type IN ('receipt_voucher','payment_voucher') AND v.id = t.source_id
             LEFT JOIN manufacturing_orders mo ON t.source_type = 'manufacturing' AND mo.id = t.source_id
             LEFT JOIN opening_balances ob ON t.source_type IN ('opening_balance','opening_balance_reversal') AND ob.id = t.source_id
            WHERE t.deleted_at IS NULL AND t.transaction_date <= ?`;
    return this.dataSource.query(sql, [asOf]);
  }

  private async partyMeta(kind: PartyKind, ids: string[]) {
    if (!ids.length) return new Map<string, { name: string; code: string | null; paymentTerms: number | null; creditLimit: number }>();
    const table = kind === 'customer' ? 'customers' : 'suppliers';
    const limit = kind === 'customer' ? 'credit_limit' : '0';
    const rows: { id: string; name: string; code: string | null; terms: number | null; lim: string }[] = await this.dataSource.query(
      `SELECT id, name, code, payment_terms terms, ${limit} lim FROM ${table} WHERE id IN (?)`,
      [ids],
    );
    return new Map(rows.map((r) => [r.id, { name: r.name, code: r.code, paymentTerms: r.terms == null ? null : Number(r.terms), creditLimit: Number(r.lim) || 0 }]));
  }

  /** Treasuries and bank accounts visible to the caller (inactive ones too: their balance is still cash). */
  private async cashAccounts(branchId: string | undefined, scope: BranchScope): Promise<CashAccount[]> {
    if (scope !== null && scope.length === 0) return [];
    const tWhere: string[] = ['t.deleted_at IS NULL'];
    const tParams: unknown[] = [];
    if (scope !== null) {
      tWhere.push('t.branch_id IN (?)');
      tParams.push(scope);
    }
    if (branchId) {
      tWhere.push('t.branch_id = ?');
      tParams.push(branchId);
    }
    const bWhere: string[] = ['b.deleted_at IS NULL'];
    const bParams: unknown[] = [];
    const linked = (alias: string) =>
      `(EXISTS (SELECT 1 FROM bank_account_branches ${alias} WHERE ${alias}.bank_account_id = b.id AND ${alias}.branch_id IN (?))
        OR NOT EXISTS (SELECT 1 FROM bank_account_branches ${alias}x WHERE ${alias}x.bank_account_id = b.id))`;
    if (scope !== null) {
      bWhere.push(linked('bs'));
      bParams.push(scope);
    }
    if (branchId) {
      bWhere.push(linked('bf'));
      bParams.push([branchId]);
    }
    const [treasuries, banks] = await Promise.all([
      this.dataSource.query(
        `SELECT t.id, t.code, t.name, t.branch_id branchId, br.name branchName, t.is_active isActive
           FROM treasuries t LEFT JOIN branches br ON br.id = t.branch_id WHERE ${tWhere.join(' AND ')}`,
        tParams,
      ) as Promise<{ id: string; code: string; name: string; branchId: string; branchName: string | null; isActive: number }[]>,
      this.dataSource.query(
        `SELECT b.id, b.code, CONCAT(b.bank_name, ' — ', b.account_name) name, b.is_active isActive FROM bank_accounts b WHERE ${bWhere.join(' AND ')}`,
        bParams,
      ) as Promise<{ id: string; code: string; name: string; isActive: number }[]>,
    ]);
    return [
      ...treasuries.map((t) => ({ id: t.id, kind: 'treasury' as const, code: t.code, name: t.name, branchId: t.branchId, branchName: t.branchName, isActive: !!Number(t.isActive) })),
      ...banks.map((b) => ({ id: b.id, kind: 'bank' as const, code: b.code, name: b.name, branchId: null, branchName: null, isActive: !!Number(b.isActive) })),
    ];
  }

  private async cashTxns(treasuryIds: string[], bankIds: string[], to: string) {
    type Raw = { accountId: string; d: string; type: string; st: string | null; num: string | null; descr: string | null; debit: string; credit: string };
    const [t, b] = await Promise.all([
      treasuryIds.length
        ? (this.dataSource.query(
            `SELECT treasury_id accountId, DATE_FORMAT(transaction_date,'%Y-%m-%d') d, type, source_type st, source_number num, description descr, debit, credit
               FROM treasury_transactions WHERE deleted_at IS NULL AND treasury_id IN (?) AND transaction_date <= ?`,
            [treasuryIds, to],
          ) as Promise<Raw[]>)
        : Promise.resolve([] as Raw[]),
      bankIds.length
        ? (this.dataSource.query(
            `SELECT bank_account_id accountId, DATE_FORMAT(transaction_date,'%Y-%m-%d') d, type, source_type st, source_number num, description descr, debit, credit
               FROM bank_transactions WHERE deleted_at IS NULL AND bank_account_id IN (?) AND transaction_date <= ?`,
            [bankIds, to],
          ) as Promise<Raw[]>)
        : Promise.resolve([] as Raw[]),
    ]);
    const map = (kind: 'treasury' | 'bank') => (r: Raw) => ({
      kind,
      accountId: r.accountId,
      date: r.d,
      type: r.type,
      sourceType: r.st,
      sourceNumber: r.num,
      description: r.descr,
      debit: Number(r.debit),
      credit: Number(r.credit),
    });
    return [...t.map(map('treasury')), ...b.map(map('bank'))];
  }

  /** Latest posted receipt / payment vouchers in the window. */
  private async recentVouchers(branchId: string | undefined, scope: BranchScope, w: FcWindow) {
    if (scope !== null && scope.length === 0) return { receipts: [], payments: [] };
    const where = [`v.deleted_at IS NULL`, `v.status IN ('posted','reversed')`, `v.voucher_date BETWEEN ? AND ?`, `v.type = ?`];
    const base: unknown[] = [w.from, w.to];
    const extra: unknown[] = [];
    if (scope !== null) {
      where.push('v.branch_id IN (?)');
      extra.push(scope);
    }
    if (branchId) {
      where.push('v.branch_id = ?');
      extra.push(branchId);
    }
    const run = async (type: 'receipt' | 'payment') => {
      const rows: { id: string; num: string | null; d: string; party: string | null; amount: string; method: string; status: string; branchName: string | null }[] =
        await this.dataSource.query(
          `SELECT v.id, v.voucher_number num, DATE_FORMAT(v.voucher_date,'%Y-%m-%d') d, v.party_name party, v.amount, v.payment_method method, v.status, br.name branchName
             FROM vouchers v LEFT JOIN branches br ON br.id = v.branch_id
            WHERE ${where.join(' AND ')} ORDER BY v.voucher_date DESC, v.created_at DESC LIMIT 8`,
          [...base, type, ...extra],
        );
      return rows.map((r) => ({ id: r.id, number: r.num, date: r.d, partyName: r.party, amount: round2(Number(r.amount)), method: r.method, status: r.status, branchName: r.branchName }));
    };
    const [receipts, payments] = await Promise.all([run('receipt'), run('payment')]);
    return { receipts, payments };
  }
}
