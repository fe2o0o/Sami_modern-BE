import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { NotificationService } from '../notification.service';
import { NotificationSeverity, NotificationType } from '../notification.enum';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- raw SQL rows
type Row = Record<string, any>;

function money(v: unknown): string {
  return (Number(v) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

const METHOD_LABEL: Record<string, string> = { treasury: 'خزينة', bank: 'بنك' };

/**
 * Treasury (receipt / payment vouchers) and accounting (journal reversal,
 * period / fiscal-year close). Called by the controllers after the action
 * committed; fire-and-forget. Recipients = the admin's rule.
 */
@Injectable()
export class FinanceNotifications {
  private readonly logger = new Logger(FinanceNotifications.name);

  constructor(
    private readonly notifications: NotificationService,
    private readonly dataSource: DataSource,
  ) {}

  private run(label: string, fn: () => Promise<void>): void {
    void fn().catch((err: Error) => this.logger.error(`${label}: ${err.message}`));
  }

  private async one(sql: string, params: unknown[]): Promise<Row | undefined> {
    return ((await this.dataSource.query(sql, params)) as Row[])[0];
  }

  private async userName(id: string | null | undefined): Promise<string> {
    if (!id) return '';
    return String((await this.one('SELECT full_name AS name FROM users WHERE id = ?', [id]))?.name ?? '');
  }

  // ── vouchers ────────────────────────────────────────

  private voucher(id: string) {
    return this.one(
      `SELECT v.id, v.voucher_number AS number, v.type, v.party_type AS partyType, v.party_id AS partyId,
              COALESCE(v.party_name, c.name, s.name, a.account_name_ar) AS party, v.payment_method AS method, v.amount,
              v.branch_id AS branchId, v.reversal_reason AS reason, DATE_FORMAT(v.voucher_date, '%Y-%m-%d') AS date
         FROM vouchers v
         LEFT JOIN customers c ON v.party_type = 'customer' AND c.id = v.party_id
         LEFT JOIN suppliers s ON v.party_type = 'supplier' AND s.id = v.party_id
         LEFT JOIN chart_of_accounts a ON a.id = v.account_id
        WHERE v.id = ?`,
      [id],
    );
  }

  voucherPosted(id: string, actorId: string | null | undefined): void {
    this.run('voucherPosted', async () => {
      const v = await this.voucher(id);
      if (!v) return;
      const receipt = v.type === 'receipt';
      const params = { number: v.number, party: v.party ?? '—', amount: money(v.amount), methodLabel: METHOD_LABEL[v.method] ?? '', actor: await this.userName(actorId) };
      await this.notifications.emit(receipt ? NotificationType.VOUCHER_RECEIPT_POSTED : NotificationType.VOUCHER_PAYMENT_POSTED, {
        branchIds: [v.branchId],
        excludeUserIds: [actorId],
        staff: {
          severity: receipt ? NotificationSeverity.SUCCESS : NotificationSeverity.INFO,
          title: receipt ? 'سند قبض {number} — {amount}' : 'سند صرف {number} — {amount}',
          body: receipt ? 'من {party} · {methodLabel} · بواسطة {actor}' : 'إلى {party} · {methodLabel} · بواسطة {actor}',
          params,
          link: `/app/financial/vouchers/${id}`,
          entityType: 'voucher',
          entityId: id,
          branchId: v.branchId ?? null,
          actorUserId: actorId ?? null,
        },
      });
      if (receipt && v.partyType === 'customer' && v.partyId) await this.customerSettled(v, actorId);
    });
  }

  /** The receipt brought the customer's balance to zero (or credit). */
  private async customerSettled(v: Row, actorId: string | null | undefined): Promise<void> {
    const r = await this.one('SELECT COALESCE(SUM(debit - credit), 0) AS balance FROM customer_transactions WHERE customer_id = ? AND deleted_at IS NULL', [v.partyId]);
    const balance = Number(r?.balance ?? 0);
    if (balance > 0.009 || balance + Number(v.amount) <= 0.009) return; // still owes / already settled before
    await this.notifications.emit(NotificationType.CUSTOMER_SETTLED, {
      branchIds: [v.branchId],
      excludeUserIds: [actorId],
      staff: {
        severity: NotificationSeverity.SUCCESS,
        title: 'العميل {party} سدّد رصيده بالكامل',
        body: 'آخر سداد: سند قبض {number} — {amount}',
        params: { party: v.party ?? '', number: v.number, amount: money(v.amount) },
        link: `/app/master-data/customers/${v.partyId}`,
        entityType: 'customer',
        entityId: String(v.partyId),
        branchId: v.branchId ?? null,
        actorUserId: actorId ?? null,
      },
    });
  }

  voucherReversed(id: string, actorId: string | null | undefined): void {
    this.run('voucherReversed', async () => {
      const v = await this.voucher(id);
      if (!v) return;
      await this.notifications.emit(NotificationType.VOUCHER_REVERSED, {
        branchIds: [v.branchId],
        excludeUserIds: [actorId],
        staff: {
          severity: NotificationSeverity.DANGER,
          title: v.type === 'receipt' ? 'عكس سند قبض {number}' : 'عكس سند صرف {number}',
          body: '{party} · {amount} · السبب: {reason} · بواسطة {actor}',
          params: { number: v.number, party: v.party ?? '—', amount: money(v.amount), reason: v.reason || '—', actor: await this.userName(actorId) },
          link: `/app/financial/vouchers/${id}`,
          entityType: 'voucher',
          entityId: id,
          branchId: v.branchId ?? null,
          actorUserId: actorId ?? null,
        },
      });
    });
  }

  // ── accounting ──────────────────────────────────────

  journalReversed(id: string, actorId: string | null | undefined): void {
    this.run('journalReversed', async () => {
      const j = await this.one(
        `SELECT entry_number AS number, description, total_debit AS amount, branch_id AS branchId, reversal_reason AS reason
           FROM journal_entries WHERE id = ?`,
        [id],
      );
      if (!j) return;
      await this.notifications.emit(NotificationType.JOURNAL_ENTRY_REVERSED, {
        branchIds: [j.branchId],
        excludeUserIds: [actorId],
        staff: {
          severity: NotificationSeverity.WARNING,
          title: 'عكس القيد {number}',
          body: '{description} · {amount} · السبب: {reason} · بواسطة {actor}',
          params: { number: j.number, description: j.description || '—', amount: money(j.amount), reason: j.reason || '—', actor: await this.userName(actorId) },
          link: `/app/financial/journal-entries/${id}`,
          entityType: 'journal_entry',
          entityId: id,
          branchId: j.branchId ?? null,
          actorUserId: actorId ?? null,
        },
      });
    });
  }

  periodChanged(id: string, action: 'closed' | 'reopened', actorId: string | null | undefined): void {
    this.run('periodChanged', async () => {
      const p = await this.one(
        `SELECT p.name, p.fiscal_year_id AS fy, y.name AS year FROM accounting_periods p
           LEFT JOIN fiscal_years y ON y.id = p.fiscal_year_id WHERE p.id = ?`,
        [id],
      );
      if (!p) return;
      const closed = action === 'closed';
      await this.notifications.emit(closed ? NotificationType.ACCOUNTING_PERIOD_CLOSED : NotificationType.ACCOUNTING_PERIOD_REOPENED, {
        excludeUserIds: [actorId],
        staff: {
          severity: closed ? NotificationSeverity.INFO : NotificationSeverity.WARNING,
          title: closed ? 'إغلاق الفترة المحاسبية {period}' : 'إعادة فتح الفترة المحاسبية {period}',
          body: closed ? 'السنة المالية {year} · لا قيود جديدة على هذه الفترة · بواسطة {actor}' : 'السنة المالية {year} · يمكن التسجيل عليها مرة أخرى · بواسطة {actor}',
          params: { period: p.name, year: p.year ?? '', actor: await this.userName(actorId) },
          link: p.fy ? `/app/settings/fiscal-years/${p.fy}` : null,
          entityType: 'accounting_period',
          entityId: id,
          actorUserId: actorId ?? null,
        },
      });
    });
  }

  fiscalYearChanged(id: string, action: 'closed' | 'reopened', actorId: string | null | undefined): void {
    this.run('fiscalYearChanged', async () => {
      const y = await this.one('SELECT name, closed_by AS closedBy FROM fiscal_years WHERE id = ?', [id]);
      if (!y) return;
      const closed = action === 'closed';
      await this.notifications.emit(closed ? NotificationType.FISCAL_YEAR_CLOSED : NotificationType.FISCAL_YEAR_REOPENED, {
        excludeUserIds: [actorId],
        staff: {
          severity: closed ? NotificationSeverity.SUCCESS : NotificationSeverity.WARNING,
          title: closed ? 'إقفال السنة المالية {year}' : 'إعادة فتح السنة المالية {year}',
          body: closed ? 'تم ترحيل قيد الإقفال · بواسطة {actor}' : 'أصبحت السنة مفتوحة للتسجيل والتعديل · بواسطة {actor}',
          params: { year: y.name, actor: await this.userName(actorId) },
          link: `/app/settings/fiscal-years/${id}`,
          entityType: 'fiscal_year',
          entityId: id,
          actorUserId: actorId ?? null,
        },
      });
    });
  }
}
