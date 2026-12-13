import { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { StockAuditService, AuditActor } from '../src/modules/stock-audit/stock-audit.service';
import { StockAuditEntrySource, StockAuditReason } from '../src/modules/stock-audit/stock-audit.enum';
import { StockService } from '../src/modules/stock/stock.service';
import { StockMovementType } from '../src/modules/stock/enums/stock.enum';
import { StockAuditExcelService } from '../src/modules/stock-audit/stock-audit-excel.service';
import { Workbook } from 'exceljs';
import { StockAuditNotifications } from '../src/modules/notification/producers/stock-audit.notifications';

/**
 * WRITES to the database in .env (run on a dev copy only):
 *   STOCK_AUDIT_DB_TEST=1 npm run test:e2e -- stock-audit
 * One audit on a warehouse that has stock: start (snapshot, freeze), count a
 * shortage and a surplus, submit, approve (posts ONE adjustment whose stock and
 * journal match the sheet), then reverse it (stock back to where it was).
 * The audit stays behind as history (completed, sheet reversed).
 */
const enabled = process.env.STOCK_AUDIT_DB_TEST === '1';
const near = (a: number, b: number) => expect(Math.abs(a - b)).toBeLessThan(0.01);

(enabled ? describe : describe.skip)('stock audit ↔ database (writes)', () => {
  let app: INestApplicationContext;
  let ds: DataSource;
  let audits: StockAuditService;
  let stock: StockService;
  let excel: StockAuditExcelService;
  let notify: StockAuditNotifications;

  beforeAll(async () => {
    app = await NestFactory.createApplicationContext(AppModule, { logger: false });
    ds = app.get(DataSource);
    audits = app.get(StockAuditService);
    stock = app.get(StockService);
    excel = app.get(StockAuditExcelService);
    notify = app.get(StockAuditNotifications);
  }, 120000);

  afterAll(async () => {
    await app?.close();
  });

  const qtyOf = async (warehouseId: string, productId: string) => {
    const [r] = await ds.query('SELECT quantity, mto_quantity FROM warehouse_stock WHERE warehouse_id = ? AND product_id = ?', [warehouseId, productId]);
    return Number(r?.quantity ?? 0) + Number(r?.mto_quantity ?? 0);
  };

  it('counts, approves (one posted adjustment) and reverses a warehouse sheet', async () => {
    const [wh]: { warehouse_id: string; n: string }[] = await ds.query(
      `SELECT ws.warehouse_id, COUNT(*) n FROM warehouse_stock ws
         JOIN warehouses w ON w.id = ws.warehouse_id AND w.is_active = 1 AND w.deleted_at IS NULL
         JOIN products p ON p.id = ws.product_id AND p.track_inventory = 1 AND p.product_type <> 'service' AND p.deleted_at IS NULL
        WHERE ws.quantity > 2 AND ws.mto_quantity = 0 AND ws.avg_cost > 0
          AND NOT EXISTS (SELECT 1 FROM stock_audit_sheets s WHERE s.warehouse_id = ws.warehouse_id AND s.status IN ('pending','counting','submitted') AND s.deleted_at IS NULL)
        GROUP BY ws.warehouse_id HAVING n >= 2 ORDER BY n DESC LIMIT 1`,
    );
    expect(wh).toBeDefined();
    const [admin]: { id: string }[] = await ds.query("SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE r.code = 'ADMIN' AND u.deleted_at IS NULL LIMIT 1");
    const actor: AuditActor = {
      userId: admin.id, employeeId: null, source: StockAuditEntrySource.ERP, scope: null, canManage: true, seeSystem: true, isSuperAdmin: true,
    };

    const { id: auditId } = await audits.create(
      { title: 'e2e جرد', warehouseIds: [wh.warehouse_id], blind: true, freezeStock: true },
      admin.id,
      null,
    );
    const tree = await audits.findOne(auditId, null);
    const today = new Date().toISOString().slice(0, 10);
    const inRange = await audits.findAll({ page: 1, perPage: 200, skip: 0, dateFrom: today, dateTo: today } as never, null);
    expect((inRange as unknown as { items: { id: string }[] }).items.some((a) => a.id === auditId)).toBe(true);
    const before = await audits.findAll({ page: 1, perPage: 200, skip: 0, dateTo: '2000-01-01' } as never, null);
    expect((before as unknown as { items: { id: string }[] }).items.some((a) => a.id === auditId)).toBe(false);
    expect(tree.branches).toHaveLength(1);
    const sheetId = tree.branches[0].sheets[0].id;

    const started = await audits.start(sheetId, actor);
    expect(started.lines).toBeGreaterThanOrEqual(2);

    // Freeze: no stock movement on the warehouse while counting.
    const detail0 = await audits.sheetDetail(sheetId, actor);
    const [a, b] = detail0.lines.filter((l) => Number((l as { snapshotQty?: number }).snapshotQty) > 2 && !(l as { snapshotMtoQty?: number }).snapshotMtoQty);
    await expect(
      ds.transaction((m) =>
        stock.issue([{ warehouseId: wh.warehouse_id, productId: a.productId, quantity: 1 }], m, {
          movementType: StockMovementType.ADJUSTMENT, sourceType: 'e2e', sourceId: sheetId, movementDate: '2026-12-10',
        }),
      ),
    ).rejects.toThrow(/مجمّد/);

    // Portal view never shows system quantities.
    const portal = await audits.sheetDetail(sheetId, { ...actor, source: StockAuditEntrySource.PORTAL, seeSystem: false, canManage: false, employeeId: 'x' }).catch((e) => e);
    expect(portal).toBeInstanceOf(Error); // not assigned → not found

    const beforeA = await qtyOf(wh.warehouse_id, a.productId);
    const beforeB = await qtyOf(wh.warehouse_id, b.productId);
    await audits.saveCounts(sheetId, { entries: [{ lineId: a.id, qty: beforeA - 1 }, { lineId: b.id, qty: 1 }, { lineId: b.id, qty: beforeB + 1, mode: 'add' as never }] }, actor);
    const counted = await audits.sheetDetail(sheetId, actor);
    const la = counted.lines.find((l) => l.id === a.id) as unknown as { varianceQty: number; countedQty: number };
    const lb = counted.lines.find((l) => l.id === b.id) as unknown as { varianceQty: number; countedQty: number };
    near(la.varianceQty, -1);
    near(lb.countedQty, beforeB + 2);
    near(lb.varianceQty, 2);

    // Without a freeze the warehouse keeps working: stock that moves after a line
    // was counted shows on the sheet (for the approver) but is not a variance.
    await audits.updateSheet(sheetId, { freezeStock: false }, admin.id, null);
    const mv = { movementType: StockMovementType.ADJUSTMENT, sourceType: 'e2e', sourceId: sheetId, movementDate: new Date().toISOString().slice(0, 10) };
    await new Promise((r) => setTimeout(r, 20));
    await ds.transaction((m) => stock.receive([{ warehouseId: wh.warehouse_id, productId: a.productId, quantity: 1, unitCost: 1 }], m, mv));
    await ds.transaction((m) => stock.issue([{ warehouseId: wh.warehouse_id, productId: a.productId, quantity: 1 }], m, { ...mv, allowNegative: true }));
    const moved = (await audits.sheetDetail(sheetId, actor)).lines.find((l) => l.id === a.id) as unknown as { movedInAfterCount: number; movedOutAfterCount: number; varianceQty: number };
    near(moved.movedInAfterCount, 1);
    near(moved.movedOutAfterCount, 1);
    near(moved.varianceQty, -1);

    await expect(audits.submit(sheetId, { uncountedAsZero: false }, actor)).rejects.toThrow(/لم يُعدّ/);

    // Excel round trip: download, count the rest at the system qty (a / b left
    // empty = skipped), add a bad number and an unknown code, preview, import.
    const file = await excel.download(sheetId, actor);
    const wb = new Workbook();
    await wb.xlsx.load(file.buffer as never);
    const ws = wb.worksheets[0];
    const head: Record<string, number> = {};
    ws.getRow(1).eachCell((c, n) => (head[String(c.value)] = n));
    expect(head['الكمية بالنظام']).toBeUndefined(); // blind audit → no system qty in the file
    const rest = counted.lines.filter((l) => l.id !== a.id && l.id !== b.id);
    for (let r = 2; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      const line = counted.lines.find((l) => l.id === row.getCell(head['معرّف السطر']).value);
      row.getCell(head['الكمية المعدودة']).value =
        line && line.id !== a.id && line.id !== b.id ? await qtyOf(wh.warehouse_id, line.productId) : null;
    }
    ws.addRow([]).getCell(head['كود الصنف']).value = 'E2E-NO-SUCH-CODE';
    ws.getRow(ws.rowCount).getCell(head['الكمية المعدودة']).value = 3;
    const bad = ws.addRow([]);
    bad.getCell(head['كود الصنف']).value = a.productCode;
    bad.getCell(head['الكمية المعدودة']).value = 'abc';
    const upload = Buffer.from(await wb.xlsx.writeBuffer());
    const preview = await excel.preview(sheetId, { originalname: 'x.xlsx', mimetype: '', size: upload.length, buffer: upload }, 'set', actor);
    expect(preview.summary.errors).toBe(2);
    expect(preview.summary.skipped).toBe(2);
    expect(preview.entries).toHaveLength(rest.length);
    if (preview.entries.length) await audits.saveCounts(sheetId, { entries: preview.entries, excel: true }, actor);
    const [src] = await ds.query("SELECT COUNT(*) n FROM stock_audit_entries WHERE sheet_id = ? AND source = 'excel'", [sheetId]);
    expect(Number(src.n)).toBe(rest.length);
    await audits.submit(sheetId, {}, actor);

    // Notifications: «assigned» reaches the employee's portal inbox, «submitted» the approvers.
    const [emp]: { id: string }[] = await ds.query("SELECT id FROM employees WHERE deleted_at IS NULL LIMIT 1");
    const waitRows = async (type: string) => {
      for (let i = 0; i < 40; i++) {
        const rows: { user_id: string | null; employee_id: string | null; link: string }[] = await ds.query(
          'SELECT user_id, employee_id, link FROM notifications WHERE type = ? AND entity_id = ?', [type, sheetId]);
        if (rows.length) return rows;
        await new Promise((r) => setTimeout(r, 50));
      }
      return [];
    };
    try {
      await ds.query("UPDATE stock_audit_sheets SET status = 'counting' WHERE id = ?", [sheetId]); // assigned only for open counts
      notify.assigned([{ sheetId, employeeIds: [emp.id] }], admin.id);
      const assigned = await waitRows('stock_audit.assigned');
      expect(assigned.some((r) => r.employee_id === emp.id && r.link === `/audit/${sheetId}`)).toBe(true);
      await ds.query("UPDATE stock_audit_sheets SET status = 'submitted' WHERE id = ?", [sheetId]);
      notify.submitted(sheetId, { userId: null });
      const submitted = await waitRows('stock_audit.submitted');
      expect(submitted.some((r) => r.user_id === admin.id)).toBe(true); // super-admin holds approve
    } finally {
      await ds.query("DELETE FROM notifications WHERE entity_id = ? AND type LIKE 'stock_audit.%'", [sheetId]);
    }

    // A2: sent back for line «a» only → «b» and new items are locked; «a» can be corrected again.
    const bBefore = (await audits.sheetDetail(sheetId, actor)).lines.find((l) => l.id === b.id)!.countedQty;
    await audits.returnSheet(sheetId, { note: 'e2e recount a', lineIds: [a.id] }, admin.id, null);
    const back = await audits.sheetDetail(sheetId, actor);
    expect(back.lines.find((l) => l.id === a.id)).toMatchObject({ recountOpen: true, lineStatus: 'recount' });
    expect(back.lines.find((l) => l.id === b.id)?.recountOpen).toBe(false);
    await expect(audits.saveCounts(sheetId, { entries: [{ lineId: b.id, qty: 999 }] }, actor)).rejects.toThrow(/أصناف محددة فقط/);
    await audits.saveCounts(sheetId, { entries: [{ lineId: a.id, qty: beforeA + 5 }] }, actor);
    await audits.saveCounts(sheetId, { entries: [{ lineId: a.id, qty: beforeA - 1 }] }, actor); // still open after a recount
    await audits.submit(sheetId, {}, actor);
    const resubmitted = await audits.sheetDetail(sheetId, actor);
    expect(resubmitted.lines.every((l) => !l.recountOpen)).toBe(true);
    expect(resubmitted.lines.find((l) => l.id === b.id)!.countedQty).toBe(bBefore);

    await expect(audits.approve(sheetId, {}, actor)).rejects.toThrow(/سبب الفرق/);
    await audits.saveReasons(sheetId, { lines: [{ lineId: a.id, reasonCode: StockAuditReason.DAMAGE }, { lineId: b.id, reasonCode: StockAuditReason.UNRECORDED_RECEIPT }] }, actor, true);
    const approved = await audits.approve(sheetId, {}, actor);
    expect(approved.adjustmentNumber).toMatch(/^ADJ-/);

    near(await qtyOf(wh.warehouse_id, a.productId), beforeA - 1);
    near(await qtyOf(wh.warehouse_id, b.productId), beforeB + 2);

    const [adj] = await ds.query('SELECT status, total_value, source_type, source_id, journal_entry_id FROM inventory_adjustments WHERE id = ?', [approved.inventoryAdjustmentId]);
    expect(adj.status).toBe('posted');
    expect(adj.source_type).toBe('stock_audit');
    expect(adj.source_id).toBe(sheetId);
    const after = await audits.sheetDetail(sheetId, actor);
    near(Number(after.sheet.netValue), Number(adj.total_value));
    const [je] = await ds.query('SELECT SUM(debit) d, SUM(credit) c FROM journal_entry_lines WHERE journal_entry_id = ?', [adj.journal_entry_id]);
    near(Number(je.d), Number(je.c));
    near(Number(je.d), Number(after.sheet.shortageValue) + Number(after.sheet.surplusValue));

    const report = await audits.variances(auditId, null);
    expect(report.lines.map((l) => l.productName).sort()).toEqual([a.productName, b.productName].sort());

    await audits.reverse(sheetId, { reason: 'e2e عكس', reversalDate: new Date().toISOString().slice(0, 10) }, admin.id, null);
    near(await qtyOf(wh.warehouse_id, a.productId), beforeA);
    near(await qtyOf(wh.warehouse_id, b.productId), beforeB);
    const final = await audits.findOne(auditId, null);
    expect(final.status).toBe('completed');
    expect(final.branches[0].sheets[0].status).toBe('reversed');
  }, 120000);
});
