import { AccountSubType, AccountType } from '../chart-of-account/enums/account.enum';
import {
  AccountNode,
  agingBucket,
  bucketKeys,
  compareWindow,
  dueWindows,
  movementKind,
  partyPosition,
  partyRisk,
  performanceTotals,
  pnlAmount,
  pnlClass,
  positionClass,
} from './financial-center-math';

describe('financial-center-math', () => {
  describe('compareWindow', () => {
    it('previous = same length right before', () =>
      expect(compareWindow('2026-11-01', '2026-11-30', 'previous')).toEqual({ from: '2026-10-02', to: '2026-10-31' }));
    it('last_year = same dates a year earlier', () =>
      expect(compareWindow('2026-11-01', '2026-11-30', 'last_year')).toEqual({ from: '2025-11-01', to: '2025-11-30' }));
    it('custom uses the given window, none returns null', () => {
      expect(compareWindow('2026-11-01', '2026-11-30', 'custom', { from: '2026-01-01', to: '2026-01-31' })).toEqual({ from: '2026-01-01', to: '2026-01-31' });
      expect(compareWindow('2026-11-01', '2026-11-30', 'none')).toBeNull();
    });
  });

  describe('bucketKeys', () => {
    it('fills every month across a year boundary', () =>
      expect(bucketKeys('2025-11-15', '2026-02-10', 'month')).toEqual(['2025-11', '2025-12', '2026-01', '2026-02']));
    it('fills every day', () => expect(bucketKeys('2026-02-27', '2026-03-02', 'day')).toEqual(['2026-02-27', '2026-02-28', '2026-03-01', '2026-03-02']));
  });

  describe('profitability waterfall', () => {
    it('classifies accounts by type and sub-type', () => {
      expect(pnlClass(AccountType.REVENUE, AccountSubType.SALES_REVENUE)).toBe('revenue');
      expect(pnlClass(AccountType.REVENUE, AccountSubType.SALES_RETURN)).toBe('revenue');
      expect(pnlClass(AccountType.REVENUE, AccountSubType.OTHER_REVENUE)).toBe('otherRevenue');
      expect(pnlClass(AccountType.EXPENSE, AccountSubType.COGS)).toBe('cogs');
      expect(pnlClass(AccountType.EXPENSE, AccountSubType.MANUFACTURING_EXPENSE)).toBe('operatingExpense');
      expect(pnlClass(AccountType.EXPENSE, null)).toBe('operatingExpense');
      expect(pnlClass(AccountType.EXPENSE, AccountSubType.OTHER_EXPENSE)).toBe('otherExpense');
      expect(pnlClass(AccountType.ASSET, AccountSubType.CASH)).toBeNull();
    });
    it('a sales return (debit on revenue) reduces revenue', () => expect(pnlAmount('revenue', 500, 0)).toBe(-500));
    it('net profit equals total revenue minus total expenses', () => {
      const t = performanceTotals({ revenue: 1000, otherRevenue: 50, cogs: 600, operatingExpense: 200, otherExpense: 30 });
      expect(t.grossProfit).toBe(400);
      expect(t.operatingProfit).toBe(200);
      expect(t.netProfit).toBe(220);
      expect(t.netProfit).toBe(1000 + 50 - (600 + 200 + 30));
      expect(t.grossMargin).toBe(40);
      expect(t.totalExpenses).toBe(830);
    });
    it('margins are null without revenue', () => expect(performanceTotals({ revenue: 0, otherRevenue: 0, cogs: 0, operatingExpense: 10, otherExpense: 0 }).grossMargin).toBeNull());
  });

  describe('positionClass', () => {
    const node = (id: string, parentId: string | null, type: AccountType, subType: AccountSubType | null): AccountNode => ({ id, parentId, type, subType });
    const inv = node('inv', null, AccountType.ASSET, null);
    const raw = node('raw', 'inv', AccountType.ASSET, AccountSubType.INVENTORY_RAW_MATERIAL);
    const goodsSold = node('gs', 'inv', AccountType.ASSET, null);
    const children = new Map([['inv', [raw, goodsSold]]]);
    it('uses the sub-type when set', () => expect(positionClass(raw, children)).toEqual({ cls: 'inventory', inferred: false }));
    it('inherits the class of its classified siblings', () => expect(positionClass(goodsSold, children)).toEqual({ cls: 'inventory', inferred: true }));
    it('falls back to other assets', () => expect(positionClass(node('x', null, AccountType.ASSET, null), children)).toEqual({ cls: 'otherAssets', inferred: false }));
    it('ignores revenue/expense accounts', () => expect(positionClass(node('r', null, AccountType.REVENUE, null), children)).toBeNull());
  });

  describe('party aging (FIFO)', () => {
    const m = (date: string, type: string, amount: number, sourceType: string | null = null, sourceId: string | null = null, rowId = `${date}-${type}-${amount}`) => ({ date, type, amount, sourceType, sourceId, rowId });

    it('classifies movements', () => {
      expect(movementKind('receipt', 'sales_invoice')).toBe('payment');
      expect(movementKind('sales_return', 'sales_return')).toBe('return');
      expect(movementKind('reversal', 'receipt_voucher')).toBe('payment');
      expect(movementKind('reversal', 'sales_invoice')).toBe('charge');
      expect(movementKind('manufacturing_fee', 'manufacturing')).toBe('charge');
    });

    it('payments settle the oldest invoices first', () => {
      const p = partyPosition(
        [m('2026-01-01', 'sales_invoice', 1000, 'sales_invoice', 'A'), m('2026-03-01', 'sales_invoice', 500, 'sales_invoice', 'B'), m('2026-03-10', 'receipt', -1200, 'receipt_voucher', 'V')],
        '2026-04-15',
        30,
      );
      expect(p.outstanding).toBe(300);
      // 300 left = part of invoice B (dated 03-01, due 03-31 → 15 days overdue)
      expect(p.openItems).toEqual([{ date: '2026-03-01', dueDate: '2026-03-31', amount: 300, daysOverdue: 15, sourceType: 'sales_invoice', sourceId: 'B' }]);
      expect(p.aging.d1_30).toBe(300);
      expect(p.overdue).toBe(300);
      expect(p.payments).toBe(1200);
    });

    it('a reversed invoice is never an open item', () => {
      const p = partyPosition(
        [m('2026-01-01', 'sales_invoice', 1000, 'sales_invoice', 'A'), m('2026-02-01', 'sales_invoice', 600, 'sales_invoice', 'B'), m('2026-02-05', 'reversal', -600, 'sales_invoice', 'B')],
        '2026-02-10',
        0,
      );
      expect(p.outstanding).toBe(1000);
      expect(p.openItems.map((i) => i.date)).toEqual(['2026-01-01']);
      expect(p.charges).toBe(1000);
    });

    it('ignores movements after the as-of date and returns ages credit balances as none', () => {
      const p = partyPosition([m('2026-01-01', 'sales_invoice', 100, 'sales_invoice', 'A'), m('2026-01-02', 'sales_return', -150, 'sales_return', 'R'), m('2026-05-01', 'sales_invoice', 999, 'sales_invoice', 'Z')], '2026-02-01', 0);
      expect(p.outstanding).toBe(-50);
      expect(p.openItems).toEqual([]);
      expect(p.returns).toBe(150);
    });

    it('buckets and risk', () => {
      expect(agingBucket(0)).toBe('current');
      expect(agingBucket(30)).toBe('d1_30');
      expect(agingBucket(31)).toBe('d31_60');
      expect(agingBucket(91)).toBe('d90_plus');
      const old = partyPosition([m('2025-01-01', 'sales_invoice', 100, 'sales_invoice', 'A')], '2026-01-01', 0);
      expect(partyRisk(old)).toBe('high');
      const fresh = partyPosition([m('2026-01-01', 'sales_invoice', 100, 'sales_invoice', 'A')], '2026-01-01', 30);
      expect(partyRisk(fresh)).toBe('ok');
      expect(partyRisk(fresh, 50)).toBe('high');
    });

    it('splits not-yet-due items by due window', () => {
      const w = dueWindows(
        [
          { date: '2026-01-01', dueDate: '2026-01-20', amount: 100, daysOverdue: 0, sourceType: null, sourceId: null },
          { date: '2026-01-01', dueDate: '2026-03-01', amount: 50, daysOverdue: 0, sourceType: null, sourceId: null },
          { date: '2025-12-01', dueDate: '2025-12-15', amount: 30, daysOverdue: 17, sourceType: null, sourceId: null },
        ],
        '2026-01-01',
      );
      expect(w).toEqual({ d0_30: 100, d31_60: 50, d61_90: 0, beyond90: 0, overdue: 30 });
    });
  });
});
