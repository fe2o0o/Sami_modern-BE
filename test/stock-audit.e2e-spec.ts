import { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { StockAuditService, AuditActor } from '../src/modules/stock-audit/stock-audit.service';
import { StockAuditEntrySource, StockAuditReason } from '../src/modules/stock-audit/stock-audit.enum';
import { StockService } from '../src/modules/stock/stock.service';
import { StockMovementType } from '../src/modules/stock/enums/stock.enum';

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

  beforeAll(async () => {
    app = await NestFactory.createApplicationContext(AppModule, { logger: false });
    ds = app.get(DataSource);
    audits = app.get(StockAuditService);
    stock = app.get(StockService);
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

    await audits.submit(sheetId, { uncountedAsZero: false }, actor).catch(async (e) => {
      expect(String(e.message)).toMatch(/لم يُعدّ/);
      // Everything else counted exactly as the system says.
      const rest = counted.lines.filter((l) => l.id !== a.id && l.id !== b.id);
      if (rest.length) {
        const entries: { lineId: string; qty: number }[] = [];
        for (const l of rest) entries.push({ lineId: l.id, qty: await qtyOf(wh.warehouse_id, l.productId) });
        await audits.saveCounts(sheetId, { entries }, actor);
      }
      await audits.submit(sheetId, {}, actor);
    });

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

    await audits.reverse(sheetId, { reason: 'e2e عكس', reversalDate: new Date().toISOString().slice(0, 10) }, admin.id, null);
    near(await qtyOf(wh.warehouse_id, a.productId), beforeA);
    near(await qtyOf(wh.warehouse_id, b.productId), beforeB);
    const final = await audits.findOne(auditId, null);
    expect(final.status).toBe('completed');
    expect(final.branches[0].sheets[0].status).toBe('reversed');
  }, 120000);
});
