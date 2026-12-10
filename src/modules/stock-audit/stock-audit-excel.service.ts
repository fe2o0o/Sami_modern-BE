import { BadRequestException, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { CellValue, Workbook } from 'exceljs';
import type { UploadedExcel } from '../../common/excel/excel.types';
import { ProductType } from '../product/enums/product-type.enum';
import { StockAuditLine } from './entities/stock-audit-line.entity';
import { StockAuditEntryMode, StockAuditSheetStatus } from './stock-audit.enum';
import { AuditActor, StockAuditService } from './stock-audit.service';

const EPS = 1e-6;
const round3 = (v: number) => Math.round((v + Number.EPSILON) * 1000) / 1000;

/** Column headers — the upload finds its columns by these texts (any order). */
const H = {
  id: 'معرّف السطر',
  code: 'كود الصنف',
  barcode: 'الباركود',
  name: 'اسم الصنف',
  unit: 'الوحدة',
  category: 'التصنيف',
  location: 'الموقع',
  system: 'الكمية بالنظام',
  counted: 'الكمية المعدودة',
} as const;

const META_SHEET = 'meta';

export type ExcelRowStatus = 'ok' | 'new' | 'error';

export interface ExcelPreviewRow {
  row: number;
  code: string | null;
  productName: string | null;
  lineId: string | null;
  qty: number | null;
  currentQty: number | null;
  resultingQty: number | null;
  location: string | null;
  status: ExcelRowStatus;
  error: string | null;
}

/**
 * Count sheets as Excel: download the sheet (one row per line, hidden line id)
 * and preview an uploaded file. The preview only checks and matches; the user
 * then confirms and the entries go through the normal «حفظ الكميات» with `excel`.
 */
@Injectable()
export class StockAuditExcelService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly audits: StockAuditService,
  ) {}

  /** The sheet as `.xlsx`. System qty only for approvers on a non-blind (or closed) sheet. */
  async download(sheetId: string, actor: AuditActor): Promise<{ buffer: Buffer; filename: string }> {
    const detail = await this.audits.sheetDetail(sheetId, actor);
    const sheet = detail.sheet;
    const closed = sheet.status === StockAuditSheetStatus.APPROVED || sheet.status === StockAuditSheetStatus.REVERSED;
    const withSystem = sheet.showSystem && actor.seeSystem && (!sheet.blind || closed);

    const wb = new Workbook();
    wb.views = [{ rightToLeft: true } as never];
    const ws = wb.addWorksheet('الجرد', { views: [{ rightToLeft: true, state: 'frozen', ySplit: 1 }] });
    const cols: { header: string; key: string; width: number; hidden?: boolean }[] = [
      { header: H.id, key: 'id', width: 10, hidden: true },
      { header: H.code, key: 'code', width: 16 },
      { header: H.barcode, key: 'barcode', width: 18 },
      { header: H.name, key: 'name', width: 36 },
      { header: H.unit, key: 'unit', width: 10 },
      { header: H.category, key: 'category', width: 18 },
      { header: H.location, key: 'location', width: 16 },
      ...(withSystem ? [{ header: H.system, key: 'system', width: 14 }] : []),
      { header: H.counted, key: 'counted', width: 16 },
    ];
    ws.columns = cols;
    const header = ws.getRow(1);
    header.height = 24;
    header.eachCell((cell) => {
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A5F' } };
      cell.alignment = { vertical: 'middle', horizontal: 'center' };
    });
    for (const l of detail.lines) {
      const sys = l as { expectedQty?: number | null; snapshotQty?: number };
      const row = ws.addRow({
        id: l.id,
        code: l.productCode,
        barcode: l.barcode,
        name: l.productName,
        unit: l.unitName,
        category: l.categoryName,
        location: l.location,
        system: withSystem ? sys.expectedQty ?? sys.snapshotQty ?? null : undefined,
        counted: l.countedQty,
      });
      const c = row.getCell('counted');
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF7E0' } };
      c.numFmt = '0.###';
    }
    ws.getColumn('id').hidden = true;

    // Which sheet the file came from — the upload refuses a file of another sheet.
    const meta = wb.addWorksheet(META_SHEET, { state: 'veryHidden' });
    meta.addRow(['sheetId', sheet.id]);
    meta.addRow(['sheetNumber', sheet.sheetNumber]);

    const buffer = Buffer.from(await wb.xlsx.writeBuffer());
    return { buffer, filename: `${sheet.sheetNumber}.xlsx` };
  }

  /**
   * Read an uploaded count file: match each row to a line (line id → product
   * code → barcode; a known product not on the sheet becomes a new line) and
   * check the quantity. Rows with an empty quantity are skipped. A product listed
   * twice is summed. Nothing is saved — `entries` is what the user confirms.
   */
  async preview(sheetId: string, file: UploadedExcel | undefined, modeRaw: string | undefined, actor: AuditActor) {
    const mode = modeRaw === StockAuditEntryMode.ADD ? StockAuditEntryMode.ADD : StockAuditEntryMode.SET;
    const sheet = await this.audits.countableSheet(sheetId, actor);
    if (!file?.buffer?.length) throw new BadRequestException('لم يتم إرفاق ملف');

    const wb = new Workbook();
    try {
      await wb.xlsx.load(file.buffer as never);
    } catch {
      throw new BadRequestException('تعذّر قراءة الملف — تأكد أنه ملف Excel صالح (.xlsx)');
    }
    const metaId = wb.getWorksheet(META_SHEET)?.getRow(1).getCell(2).value;
    if (metaId && String(metaId) !== sheet.id) throw new BadRequestException('الملف يخص ورقة جرد أخرى — نزّل ملف هذه الورقة');
    const ws = wb.worksheets.find((w) => w.name !== META_SHEET && w.state === 'visible') ?? wb.worksheets[0];
    if (!ws) throw new BadRequestException('الملف فارغ');

    const col = new Map<string, number>();
    ws.getRow(1).eachCell((cell, n) => {
      const text = cellText(cell.value)?.replace(/\*/g, '').trim();
      if (text) col.set(text, n);
    });
    if (!col.has(H.counted)) throw new BadRequestException(`عمود «${H.counted}» غير موجود في الملف`);
    if (!col.has(H.id) && !col.has(H.code) && !col.has(H.barcode)) {
      throw new BadRequestException(`يجب أن يحتوي الملف على عمود «${H.code}» أو «${H.barcode}»`);
    }

    const lines = await this.dataSource.getRepository(StockAuditLine).find({ where: { sheetId } });
    const byId = new Map(lines.map((l) => [l.id, l]));
    const byCode = new Map<string, StockAuditLine>();
    const byBarcode = new Map<string, StockAuditLine>();
    for (const l of lines) {
      if (l.productCode) byCode.set(l.productCode.toLowerCase(), l);
      if (l.barcode) byBarcode.set(l.barcode.toLowerCase(), l);
    }

    type Raw = { row: number; id: string | null; code: string | null; barcode: string | null; name: string | null; location: string | null; qtyText: string | null };
    const raws: Raw[] = [];
    const get = (r: number, h: string) => (col.has(h) ? cellText(ws.getRow(r).getCell(col.get(h)!).value) : null);
    for (let r = 2; r <= ws.rowCount; r++) {
      const raw: Raw = {
        row: r,
        id: get(r, H.id),
        code: get(r, H.code),
        barcode: get(r, H.barcode),
        name: get(r, H.name),
        location: get(r, H.location),
        qtyText: get(r, H.counted),
      };
      if (!raw.id && !raw.code && !raw.barcode && !raw.qtyText) continue; // blank row
      raws.push(raw);
    }
    if (raws.length > 5000) throw new BadRequestException('الملف أكبر من 5000 صف');

    // Codes not on the sheet: look the products up once.
    const unknown = new Set<string>();
    for (const r of raws) {
      if (r.id && byId.has(r.id)) continue;
      if (r.code && !byCode.has(r.code.toLowerCase())) unknown.add(r.code);
      if (!r.code && r.barcode && !byBarcode.has(r.barcode.toLowerCase())) unknown.add(r.barcode);
    }
    const products = new Map<string, { id: string; code: string; name: string; ok: boolean }>();
    if (unknown.size) {
      const list = [...unknown];
      const found: { id: string; code: string; barcode: string | null; name: string; product_type: string; track_inventory: number }[] =
        await this.dataSource.query(
          `SELECT id, code, barcode, name, product_type, track_inventory FROM products
            WHERE deleted_at IS NULL AND (code IN (${list.map(() => '?').join(',')}) OR barcode IN (${list.map(() => '?').join(',')}))`,
          [...list, ...list],
        );
      for (const p of found) {
        const v = { id: p.id, code: p.code, name: p.name, ok: p.product_type !== ProductType.SERVICE && Number(p.track_inventory) === 1 };
        products.set(p.code.toLowerCase(), v);
        if (p.barcode) products.set(p.barcode.toLowerCase(), v);
      }
    }

    const rows: ExcelPreviewRow[] = [];
    // One entry per line / new product: file rows of the same item are summed.
    const sums = new Map<string, { key: { lineId?: string; code?: string }; qty: number; location: string | null; current: number | null; rows: ExcelPreviewRow[] }>();
    let skipped = 0;
    for (const r of raws) {
      const base: ExcelPreviewRow = {
        row: r.row, code: r.code ?? r.barcode, productName: r.name, lineId: null,
        qty: null, currentQty: null, resultingQty: null, location: r.location, status: 'ok', error: null,
      };
      if (r.qtyText === null || r.qtyText === '') {
        skipped++;
        continue;
      }
      const qty = Number(r.qtyText.replace(/,/g, ''));
      if (!Number.isFinite(qty)) {
        rows.push({ ...base, status: 'error', error: 'الكمية ليست رقماً' });
        continue;
      }
      if (qty < 0) {
        rows.push({ ...base, status: 'error', error: 'الكمية سالبة' });
        continue;
      }
      base.qty = round3(qty);
      let line: StockAuditLine | undefined;
      if (r.id) line = byId.get(r.id);
      if (!line && r.code) line = byCode.get(r.code.toLowerCase());
      if (!line && r.barcode) line = byBarcode.get(r.barcode.toLowerCase());

      let key: string;
      let entryKey: { lineId?: string; code?: string };
      let current: number | null = null;
      if (line) {
        key = line.id;
        entryKey = { lineId: line.id };
        current = line.countedQty;
        Object.assign(base, { lineId: line.id, code: line.productCode, productName: line.productName, currentQty: line.countedQty });
      } else {
        const lookup = (r.code ?? r.barcode ?? '').toLowerCase();
        const product = lookup ? products.get(lookup) : undefined;
        if (!lookup) {
          rows.push({ ...base, status: 'error', error: 'لا يوجد كود أو باركود' });
          continue;
        }
        if (!product) {
          rows.push({ ...base, status: 'error', error: 'كود غير معروف' });
          continue;
        }
        if (!product.ok) {
          rows.push({ ...base, status: 'error', error: 'الصنف لا يُتابع في المخزون' });
          continue;
        }
        key = `p:${product.id}`;
        entryKey = { code: product.code };
        Object.assign(base, { code: product.code, productName: product.name, status: 'new' as ExcelRowStatus });
      }
      const acc = sums.get(key) ?? { key: entryKey, qty: 0, location: null, current, rows: [] };
      acc.qty = round3(acc.qty + base.qty);
      if (r.location) acc.location = r.location;
      acc.rows.push(base);
      sums.set(key, acc);
      rows.push(base);
    }

    const entries: { lineId?: string; code?: string; qty: number; mode: StockAuditEntryMode; location?: string }[] = [];
    let changed = 0;
    for (const acc of sums.values()) {
      const resulting = round3(mode === StockAuditEntryMode.ADD ? (acc.current ?? 0) + acc.qty : acc.qty);
      for (const b of acc.rows) b.resultingQty = resulting;
      if (acc.current === null || Math.abs(resulting - acc.current) > EPS) changed++;
      entries.push({ ...acc.key, qty: acc.qty, mode, ...(acc.location ? { location: acc.location } : {}) });
    }
    rows.sort((a, b) => a.row - b.row);
    return {
      mode,
      rows,
      entries,
      summary: {
        rows: raws.length,
        matched: rows.filter((r) => r.status === 'ok').length,
        newItems: rows.filter((r) => r.status === 'new').length,
        errors: rows.filter((r) => r.status === 'error').length,
        skipped,
        items: entries.length,
        changed,
      },
    };
  }
}

/** A cell's value as trimmed text (rich text, formula results, hyperlinks). */
function cellText(v: CellValue): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v.trim() || null;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    const o = v as { richText?: { text: string }[]; result?: unknown; text?: unknown; error?: unknown };
    if (o.richText) return o.richText.map((t) => t.text).join('').trim() || null;
    if ('result' in o) return o.result === undefined || o.result === null ? null : String(o.result).trim() || null;
    if (typeof o.text === 'string') return o.text.trim() || null;
  }
  return null;
}
