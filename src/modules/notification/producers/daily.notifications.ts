import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { NotificationService, NotificationContent } from '../notification.service';
import { NotificationSeverity, NotificationType } from '../notification.enum';
import { cairoToday } from '../../attendance/attendance-time.util';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- raw SQL rows
type Row = Record<string, any>;
/** One "label: value" slot of a digest; the label is an Arabic source key the clients translate. */
type Slot = [label: string, value: string | number];

const NO_BRANCH = '';

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function money(v: unknown): string {
  return (Number(v) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/**
 * Digest bodies are fixed templates of "{l1Label}: {v1} · {l2Label}: {v2} …" so
 * that both clients can translate them (each `*Label` param is translated, the
 * template itself has no words).
 */
function slots(list: Slot[]): { body: string; params: Record<string, string | number> } {
  const kept = list.filter(([, v]) => v !== 0 && v !== '0' && v !== '0.00' && v !== '');
  const params: Record<string, string | number> = {};
  const parts = kept.map(([label, value], i) => {
    params[`l${i + 1}Label`] = label;
    params[`v${i + 1}`] = value;
    return `{l${i + 1}Label}: {v${i + 1}}`;
  });
  return { body: parts.join(' · '), params };
}

export interface DailyJobResult {
  job: string;
  sent: number;
  detail: string;
}

/**
 * The morning checks (run by NotificationScheduler once a day, Cairo time).
 * Each builds per-branch figures and hands them to `emitDigest`, which sends
 * the combined digest to users who see every branch and a per-branch one to
 * branch-limited users. Idempotent per day (dedupe keys).
 */
@Injectable()
export class DailyNotifications {
  constructor(
    private readonly notifications: NotificationService,
    private readonly dataSource: DataSource,
  ) {}

  readonly jobs: Record<string, (date: string) => Promise<DailyJobResult>> = {
    [NotificationType.DAILY_SUMMARY]: (d) => this.summary(d),
    [NotificationType.DAILY_DELIVERIES]: (d) => this.deliveries(d),
    [NotificationType.DAILY_MANUFACTURING_LATE]: (d) => this.manufacturingLate(d),
    [NotificationType.DAILY_DOCUMENTS]: (d) => this.documents(d),
    [NotificationType.DAILY_STALE_DRAFTS]: (d) => this.staleDrafts(d),
    [NotificationType.DAILY_ATTENDANCE_INCOMPLETE]: (d) => this.attendanceIncomplete(d),
    [NotificationType.DAILY_OVERDUE_CUSTOMERS]: (d) => this.overdueCustomers(d),
  };

  private async q(sql: string, params: unknown[] = []): Promise<Row[]> {
    return this.dataSource.query(sql, params);
  }

  private async branchNames(): Promise<Map<string, string>> {
    return new Map((await this.q('SELECT id, name FROM branches WHERE deleted_at IS NULL')).map((b) => [String(b.id), String(b.name)]));
  }

  /** Sum per-branch numeric maps into one. */
  private total<T extends Record<string, number>>(per: Map<string, T>, zero: T): T {
    const out = { ...zero };
    for (const v of per.values()) for (const k of Object.keys(out) as (keyof T)[]) (out[k] as number) += Number(v[k]) || 0;
    return out;
  }

  private async send(
    type: NotificationType,
    date: string,
    per: Map<string, NotificationContent | null>,
    combined: NotificationContent | null,
  ): Promise<number> {
    const perBranch = new Map<string, NotificationContent>();
    for (const [b, c] of per) if (b !== NO_BRANCH && c) perBranch.set(b, c);
    return this.notifications.emitDigest(type, { combined, perBranch, dedupeKey: `${type}:${date}` });
  }

  // ── ملخص الصباح ─────────────────────────────────────

  async summary(today = cairoToday()): Promise<DailyJobResult> {
    const y = addDays(today, -1);
    type F = { sales: number; salesCount: number; returns: number; receipts: number; payments: number; delivered: number; produced: number; lateDeliveries: number; dueToday: number; lateOrders: number };
    const zero: F = { sales: 0, salesCount: 0, returns: 0, receipts: 0, payments: 0, delivered: 0, produced: 0, lateDeliveries: 0, dueToday: 0, lateOrders: 0 };
    const per = new Map<string, F>();
    const at = (b: unknown) => {
      const k = b ? String(b) : NO_BRANCH;
      if (!per.has(k)) per.set(k, { ...zero });
      return per.get(k)!;
    };
    for (const r of await this.q(
      `SELECT branch_id AS b, COUNT(*) AS n, COALESCE(SUM(total_amount), 0) AS v FROM sales_invoices
        WHERE deleted_at IS NULL AND status = 'posted' AND invoice_date = ? GROUP BY branch_id`, [y])) {
      at(r.b).sales += Number(r.v);
      at(r.b).salesCount += Number(r.n);
    }
    for (const r of await this.q(
      `SELECT branch_id AS b, COALESCE(SUM(total_amount), 0) AS v FROM sales_returns
        WHERE deleted_at IS NULL AND status = 'posted' AND return_date = ? GROUP BY branch_id`, [y])) at(r.b).returns += Number(r.v);
    for (const r of await this.q(
      `SELECT branch_id AS b, type, COALESCE(SUM(amount), 0) AS v FROM vouchers
        WHERE deleted_at IS NULL AND status = 'posted' AND voucher_date = ? GROUP BY branch_id, type`, [y])) {
      if (r.type === 'receipt') at(r.b).receipts += Number(r.v);
      else if (r.type === 'payment') at(r.b).payments += Number(r.v);
    }
    for (const r of await this.q(
      `SELECT d.branch_id AS b, COUNT(*) AS n FROM sales_delivery_items i
         INNER JOIN sales_deliveries d ON d.id = i.sales_delivery_id
        WHERE i.deleted_at IS NULL AND d.deleted_at IS NULL AND i.actual_delivery_date = ? GROUP BY d.branch_id`, [y])) at(r.b).delivered += Number(r.n);
    for (const r of await this.q(
      `SELECT branch_id AS b, COUNT(*) AS n FROM manufacturing_orders
        WHERE deleted_at IS NULL AND status IN ('produced', 'done') AND DATE(produced_at) = ? GROUP BY branch_id`, [y])) at(r.b).produced += Number(r.n);
    for (const r of await this.openDeliveries(today, today)) {
      if (r.d < today) at(r.b).lateDeliveries += 1;
      else at(r.b).dueToday += 1;
    }
    for (const r of await this.lateOrders(today, today)) if (r.d < today) at(r.b).lateOrders += 1;

    const content = (f: F, branch: string | null): NotificationContent | null => {
      const s = slots([
        ['المبيعات', f.sales ? money(f.sales) : 0],
        ['فواتير البيع', f.salesCount],
        ['المرتجعات', f.returns ? money(f.returns) : 0],
        ['التحصيلات', f.receipts ? money(f.receipts) : 0],
        ['المدفوعات', f.payments ? money(f.payments) : 0],
        ['بنود مُسلّمة', f.delivered],
        ['أوامر مُنتَجة', f.produced],
        ['تسليمات متأخرة', f.lateDeliveries],
        ['تسليمات اليوم', f.dueToday],
        ['أوامر تصنيع متأخرة', f.lateOrders],
      ]);
      if (!s.body) return null;
      return {
        severity: f.lateDeliveries || f.lateOrders ? NotificationSeverity.WARNING : NotificationSeverity.INFO,
        title: branch ? 'ملخص أمس {date} — {branch}' : 'ملخص أمس {date}',
        body: s.body,
        params: { ...s.params, date: y, branch: branch ?? '' },
        link: '/app/dashboard',
        entityType: 'daily_summary',
      };
    };
    const names = await this.branchNames();
    const perContent = new Map([...per].map(([b, f]) => [b, content(f, names.get(b) ?? '')]));
    const all = this.total(per, zero);
    const sent = await this.send(NotificationType.DAILY_SUMMARY, today, perContent, content(all, null));
    return { job: 'daily.summary', sent, detail: `sales ${all.salesCount}/${all.sales}, late deliveries ${all.lateDeliveries}, late orders ${all.lateOrders}` };
  }

  // ── التسليمات ────────────────────────────────────────

  /** Delivery notes with something still to deliver, expected on or before `until`. */
  private async openDeliveries(today: string, until: string): Promise<{ b: string; d: string; invoice: string; customer: string }[]> {
    const rows = await this.q(
      `SELECT d.branch_id AS b, DATE_FORMAT(d.expected_delivery_date, '%Y-%m-%d') AS d, d.invoice_number AS invoice,
              COALESCE(c.name, si.walk_in_customer_name, '') AS customer
         FROM sales_deliveries d
         LEFT JOIN sales_invoices si ON si.id = d.sales_invoice_id
         LEFT JOIN customers c ON c.id = d.customer_id
        WHERE d.deleted_at IS NULL AND d.status <> 'reversed' AND d.expected_delivery_date IS NOT NULL
          AND d.expected_delivery_date <= ? AND (si.id IS NULL OR si.status = 'posted')
          AND EXISTS (SELECT 1 FROM sales_delivery_items i WHERE i.sales_delivery_id = d.id AND i.deleted_at IS NULL
                       AND i.quantity - COALESCE(i.delivered_quantity, 0) - COALESCE(i.cancelled_quantity, 0) > 0)
        ORDER BY d.expected_delivery_date ASC`,
      [until],
    );
    void today;
    return rows.map((r) => ({ b: r.b ? String(r.b) : NO_BRANCH, d: String(r.d), invoice: String(r.invoice ?? ''), customer: String(r.customer ?? '') }));
  }

  async deliveries(today = cairoToday()): Promise<DailyJobResult> {
    const tomorrow = addDays(today, 1);
    const rows = await this.openDeliveries(today, tomorrow);
    const build = (list: typeof rows, branch: string | null): NotificationContent | null => {
      const late = list.filter((r) => r.d < today);
      const due = list.filter((r) => r.d === today).length;
      const next = list.filter((r) => r.d === tomorrow).length;
      if (!late.length && !due && !next) return null;
      const s = slots([['متأخرة', late.length], ['اليوم', due], ['غداً', next]]);
      const oldest = late[0];
      return {
        severity: late.length ? NotificationSeverity.WARNING : NotificationSeverity.INFO,
        title: branch ? 'تسليمات تحتاج متابعة — {branch}' : 'تسليمات تحتاج متابعة',
        body: oldest ? `${s.body} · {oldestLabel}: {oldest}` : s.body,
        params: { ...s.params, branch: branch ?? '', oldestLabel: 'الأقدم', oldest: oldest ? `${oldest.invoice} — ${oldest.customer} (${oldest.d})` : '' },
        link: '/app/sales/deliveries',
        entityType: 'sales_delivery',
      };
    };
    const names = await this.branchNames();
    const per = new Map<string, NotificationContent | null>();
    for (const b of new Set(rows.map((r) => r.b))) per.set(b, build(rows.filter((r) => r.b === b), names.get(b) ?? ''));
    const sent = await this.send(NotificationType.DAILY_DELIVERIES, today, per, build(rows, null));
    return { job: 'daily.deliveries', sent, detail: `${rows.length} open (≤ ${tomorrow})` };
  }

  // ── أوامر التصنيع ───────────────────────────────────

  private async lateOrders(today: string, until: string): Promise<{ b: string; d: string; number: string; product: string; customer: string }[]> {
    const rows = await this.q(
      `SELECT branch_id AS b, DATE_FORMAT(delivery_date, '%Y-%m-%d') AS d, order_number AS number, product_name AS product,
              COALESCE(customer_name, '') AS customer
         FROM manufacturing_orders
        WHERE deleted_at IS NULL AND status IN ('new', 'in_progress') AND delivery_date IS NOT NULL AND delivery_date <= ?
        ORDER BY delivery_date ASC`,
      [until],
    );
    void today;
    return rows.map((r) => ({ b: r.b ? String(r.b) : NO_BRANCH, d: String(r.d), number: String(r.number), product: String(r.product ?? ''), customer: String(r.customer ?? '') }));
  }

  async manufacturingLate(today = cairoToday()): Promise<DailyJobResult> {
    const soon = addDays(today, 2);
    const rows = await this.lateOrders(today, soon);
    const build = (list: typeof rows, branch: string | null): NotificationContent | null => {
      const late = list.filter((r) => r.d < today);
      const upcoming = list.length - late.length;
      if (!list.length) return null;
      const s = slots([['متأخرة', late.length], ['خلال يومين', upcoming]]);
      const oldest = late[0];
      return {
        severity: late.length ? NotificationSeverity.WARNING : NotificationSeverity.INFO,
        title: branch ? 'أوامر تصنيع تحتاج متابعة — {branch}' : 'أوامر تصنيع تحتاج متابعة',
        body: oldest ? `${s.body} · {oldestLabel}: {oldest}` : s.body,
        params: { ...s.params, branch: branch ?? '', oldestLabel: 'الأقدم', oldest: oldest ? `${oldest.number} — ${oldest.product}${oldest.customer ? ' / ' + oldest.customer : ''} (${oldest.d})` : '' },
        link: '/app/manufacturing/orders',
        entityType: 'manufacturing_order',
      };
    };
    const names = await this.branchNames();
    const per = new Map<string, NotificationContent | null>();
    for (const b of new Set(rows.map((r) => r.b))) per.set(b, build(rows.filter((r) => r.b === b), names.get(b) ?? ''));
    const sent = await this.send(NotificationType.DAILY_MANUFACTURING_LATE, today, per, build(rows, null));
    return { job: 'daily.manufacturing_late', sent, detail: `${rows.length} late/soon` };
  }

  // ── مستندات الموظفين ─────────────────────────────────

  async documents(today = cairoToday()): Promise<DailyJobResult> {
    const until = addDays(today, 30);
    const rows = await this.q(
      `SELECT doc.id, e.name AS employee, doc.title, DATE_FORMAT(doc.expiry_date, '%Y-%m-%d') AS d,
              (SELECT GROUP_CONCAT(eb.branch_id) FROM employee_branches eb WHERE eb.employee_id = e.id) AS branches
         FROM employee_documents doc
         INNER JOIN employees e ON e.id = doc.employee_id AND e.deleted_at IS NULL AND e.is_active = 1
        WHERE doc.deleted_at IS NULL AND doc.expiry_date IS NOT NULL AND doc.expiry_date <= ?
        ORDER BY doc.expiry_date ASC`,
      [until],
    );
    const list = rows.map((r) => ({
      employee: String(r.employee ?? ''),
      title: String(r.title ?? ''),
      d: String(r.d),
      branches: r.branches ? String(r.branches).split(',') : [NO_BRANCH],
    }));
    const build = (docs: typeof list, branch: string | null): NotificationContent | null => {
      if (!docs.length) return null;
      const expired = docs.filter((x) => x.d < today);
      const first = docs[0];
      const s = slots([['منتهية', expired.length], ['تنتهي خلال 30 يوماً', docs.length - expired.length]]);
      return {
        severity: expired.length ? NotificationSeverity.DANGER : NotificationSeverity.WARNING,
        title: branch ? 'مستندات موظفين تحتاج تجديد — {branch}' : 'مستندات موظفين تحتاج تجديد',
        body: `${s.body} · {firstLabel}: {first}`,
        params: { ...s.params, branch: branch ?? '', firstLabel: expired.length ? 'الأقدم' : 'الأقرب', first: `${first.employee} — ${first.title} (${first.d})` },
        link: '/app/hr/employees',
        entityType: 'employee_document',
      };
    };
    const names = await this.branchNames();
    const per = new Map<string, NotificationContent | null>();
    for (const b of new Set(list.flatMap((x) => x.branches))) per.set(b, build(list.filter((x) => x.branches.includes(b)), names.get(b) ?? ''));
    const sent = await this.send(NotificationType.DAILY_DOCUMENTS, today, per, build(list, null));
    return { job: 'daily.documents', sent, detail: `${list.length} expiring/expired` };
  }

  // ── المسودات ─────────────────────────────────────────

  async staleDrafts(today = cairoToday()): Promise<DailyJobResult> {
    const kinds: [label: string, table: string][] = [
      ['فواتير بيع', 'sales_invoices'],
      ['فواتير مشتريات', 'purchase_invoices'],
      ['مرتجعات مبيعات', 'sales_returns'],
      ['مرتجعات مشتريات', 'purchase_returns'],
      ['سندات قبض وصرف', 'vouchers'],
      ['تحويلات مخزنية', 'stock_transfers'],
      ['تسويات مخزون', 'inventory_adjustments'],
    ];
    const per = new Map<string, Map<string, number>>();
    for (const [label, table] of kinds) {
      for (const r of await this.q(
        `SELECT branch_id AS b, COUNT(*) AS n FROM \`${table}\`
          WHERE deleted_at IS NULL AND status = 'draft' AND created_at < NOW() - INTERVAL 3 DAY GROUP BY branch_id`,
      )) {
        const b = r.b ? String(r.b) : NO_BRANCH;
        if (!per.has(b)) per.set(b, new Map());
        per.get(b)!.set(label, (per.get(b)!.get(label) ?? 0) + Number(r.n));
      }
    }
    const build = (counts: Map<string, number>, branch: string | null): NotificationContent | null => {
      const s = slots(kinds.map(([label]) => [label, counts.get(label) ?? 0] as Slot));
      if (!s.body) return null;
      return {
        severity: NotificationSeverity.INFO,
        title: branch ? 'مسودات متروكة أكثر من 3 أيام — {branch}' : 'مسودات متروكة أكثر من 3 أيام',
        body: s.body,
        params: { ...s.params, branch: branch ?? '' },
        link: null,
        entityType: 'draft',
      };
    };
    const all = new Map<string, number>();
    for (const m of per.values()) for (const [k, v] of m) all.set(k, (all.get(k) ?? 0) + v);
    const names = await this.branchNames();
    const perContent = new Map([...per].map(([b, m]) => [b, build(m, names.get(b) ?? '')]));
    const sent = await this.send(NotificationType.DAILY_STALE_DRAFTS, today, perContent, build(all, null));
    return { job: 'daily.stale_drafts', sent, detail: [...all].map(([k, v]) => `${k}:${v}`).join(', ') || 'none' };
  }

  // ── بصمة انصراف منسية ───────────────────────────────

  /** Yesterday: employees whose last accepted punch was a check-in (no check-out). */
  async attendanceIncomplete(today = cairoToday()): Promise<DailyJobResult> {
    const y = addDays(today, -1);
    const rows = await this.q(
      `SELECT e.name AS employee, p.branch_id AS b, p.local_time AS t
         FROM attendance_punches p
         INNER JOIN employees e ON e.id = p.employee_id AND e.deleted_at IS NULL
        WHERE p.deleted_at IS NULL AND p.status = 'accepted' AND p.work_date = ?
          AND p.punched_at = (SELECT MAX(p2.punched_at) FROM attendance_punches p2
                               WHERE p2.employee_id = p.employee_id AND p2.work_date = p.work_date
                                 AND p2.status = 'accepted' AND p2.deleted_at IS NULL)
          AND p.punch_type = 'in'
        ORDER BY e.name`,
      [y],
    );
    const list = rows.map((r) => ({ employee: String(r.employee ?? ''), b: r.b ? String(r.b) : NO_BRANCH, t: String(r.t ?? '') }));
    const build = (items: typeof list, branch: string | null): NotificationContent | null => {
      if (!items.length) return null;
      const names = items.slice(0, 5).map((x) => x.employee).join('، ') + (items.length > 5 ? ' …' : '');
      return {
        severity: NotificationSeverity.WARNING,
        title: branch ? 'لم يسجّلوا انصراف أمس {date} — {branch}' : 'لم يسجّلوا انصراف أمس {date}',
        body: '{countLabel}: {count} · {names}',
        params: { date: y, branch: branch ?? '', countLabel: 'عدد الموظفين', count: items.length, names },
        link: '/app/hr/attendance/daily',
        entityType: 'attendance',
      };
    };
    const names = await this.branchNames();
    const per = new Map<string, NotificationContent | null>();
    for (const b of new Set(list.map((x) => x.b))) per.set(b, build(list.filter((x) => x.b === b), names.get(b) ?? ''));
    const sent = await this.send(NotificationType.DAILY_ATTENDANCE_INCOMPLETE, today, per, build(list, null));
    return { job: 'daily.attendance_incomplete', sent, detail: `${list.length} without check-out` };
  }

  // ── عملاء متأخرون في السداد ──────────────────────────

  /**
   * Customers with a receivable balance who paid nothing within their payment
   * terms (default 30 days) and whose oldest open debit is older than that.
   * Branch = the branch of their latest invoice.
   */
  async overdueCustomers(today = cairoToday()): Promise<DailyJobResult> {
    const rows = await this.q(
      `SELECT c.name, x.balance, x.lastCredit, x.firstDebit, COALESCE(NULLIF(c.payment_terms, 0), 30) AS terms,
              (SELECT si.branch_id FROM sales_invoices si WHERE si.customer_id = c.id AND si.deleted_at IS NULL
                ORDER BY si.invoice_date DESC LIMIT 1) AS b
         FROM (SELECT customer_id, SUM(debit) - SUM(credit) AS balance,
                      MAX(CASE WHEN credit > 0 THEN transaction_date END) AS lastCredit,
                      MIN(CASE WHEN debit > 0 THEN transaction_date END) AS firstDebit
                 FROM customer_transactions WHERE deleted_at IS NULL GROUP BY customer_id) x
         INNER JOIN customers c ON c.id = x.customer_id AND c.deleted_at IS NULL
        WHERE x.balance > 0.009
          AND x.firstDebit < DATE_SUB(?, INTERVAL COALESCE(NULLIF(c.payment_terms, 0), 30) DAY)
          AND (x.lastCredit IS NULL OR x.lastCredit < DATE_SUB(?, INTERVAL COALESCE(NULLIF(c.payment_terms, 0), 30) DAY))
        ORDER BY x.balance DESC`,
      [today, today],
    );
    const list = rows.map((r) => ({ name: String(r.name ?? ''), balance: Number(r.balance) || 0, b: r.b ? String(r.b) : NO_BRANCH }));
    const build = (items: typeof list, branch: string | null): NotificationContent | null => {
      if (!items.length) return null;
      const total = items.reduce((a, x) => a + x.balance, 0);
      const top = items[0];
      return {
        severity: NotificationSeverity.WARNING,
        title: branch ? 'عملاء متأخرون في السداد — {branch}' : 'عملاء متأخرون في السداد',
        body: '{countLabel}: {count} · {totalLabel}: {total} · {topLabel}: {top}',
        params: {
          branch: branch ?? '',
          countLabel: 'عدد العملاء',
          count: items.length,
          totalLabel: 'إجمالي المستحق',
          total: money(total),
          topLabel: 'الأكبر',
          top: `${top.name} (${money(top.balance)})`,
        },
        link: '/app/master-data/customers',
        entityType: 'customer',
      };
    };
    const names = await this.branchNames();
    const per = new Map<string, NotificationContent | null>();
    for (const b of new Set(list.map((x) => x.b))) per.set(b, build(list.filter((x) => x.b === b), names.get(b) ?? ''));
    const sent = await this.send(NotificationType.DAILY_OVERDUE_CUSTOMERS, today, per, build(list, null));
    return { job: 'daily.overdue_customers', sent, detail: `${list.length} overdue` };
  }
}
