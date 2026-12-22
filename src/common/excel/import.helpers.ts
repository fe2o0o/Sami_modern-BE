/**
 * Tiny per-row cell coercers shared by every entity importer. Each throws an
 * Arabic Error (caught by the import runner → becomes that row's error) when a
 * value is missing/invalid, so import handlers stay declarative.
 */

import type { EntityManager } from 'typeorm';

/** Shared note for every importer's «الكود» column. */
export const IMPORT_CODE_NOTE =
  'اتركه فارغاً ليتولّد تلقائياً، أو اكتب الكود (مثلاً من نظامك القديم) ليُحفظ كما هو — يجب أن يكون فريداً';

/**
 * Find a linked record (branch, category, unit, brand…) by its CODE or its
 * NAME, so import files can reference records whose codes were auto-generated.
 * Code wins; a name shared by several records is rejected (write the code).
 * Returns null for a blank value.
 */
export async function findByCodeOrName<T extends { id: string }>(
  manager: EntityManager,
  entity: new () => T,
  value: string | null,
  label: string,
): Promise<T | null> {
  if (!value) return null;
  const repo = manager.getRepository(entity);
  const byCode = await repo.findOne({ where: { code: value } as never });
  if (byCode) return byCode;
  const byName = await repo.find({ where: { name: value } as never, take: 2 });
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) throw new Error(`يوجد أكثر من ${label} بالاسم «${value}» — اكتب الكود بدلاً من الاسم`);
  throw new Error(`${label} «${value}» غير موجود (لا بالكود ولا بالاسم)`);
}

/** Required non-empty string. */
export function str(value: unknown, label: string): string {
  const s = value === null || value === undefined ? '' : String(value).trim();
  if (!s) throw new Error(`العمود «${label}» مطلوب`);
  return s;
}

/** Optional string → trimmed value or null. */
export function optStr(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s === '' ? null : s;
}

/** Required finite number. */
export function num(value: unknown, label: string): number {
  if (value === null || value === undefined || value === '') {
    throw new Error(`العمود «${label}» مطلوب`);
  }
  const n = typeof value === 'number' ? value : Number(String(value).replace(/,/g, ''));
  if (!Number.isFinite(n)) throw new Error(`العمود «${label}» يجب أن يكون رقماً`);
  return n;
}

/** Optional number → value or the given fallback (default 0). */
export function optNum(value: unknown, fallback = 0): number {
  if (value === null || value === undefined || value === '') return fallback;
  const n = typeof value === 'number' ? value : Number(String(value).replace(/,/g, ''));
  return Number.isFinite(n) ? n : fallback;
}

/** Boolean cell (already coerced to boolean/null by the parser) with a default. */
export function bool(value: unknown, fallback = true): boolean {
  if (value === null || value === undefined || value === '') return fallback;
  return Boolean(value);
}

/**
 * Resolve one of an enum's values from an Arabic label OR the raw enum value.
 * `labels` maps enumValue → Arabic label. Throws when nothing matches.
 */
export function enumFromLabel<T extends string>(
  value: unknown,
  labels: Record<T, string>,
  label: string,
  fallback?: T,
): T {
  const s = value === null || value === undefined ? '' : String(value).trim();
  if (!s) {
    if (fallback !== undefined) return fallback;
    throw new Error(`العمود «${label}» مطلوب`);
  }
  const lower = s.toLowerCase();
  for (const [key, arabic] of Object.entries(labels) as [T, string][]) {
    if (key.toLowerCase() === lower || arabic === s) return key;
  }
  const allowed = Object.values(labels).join('، ');
  throw new Error(`قيمة «${s}» غير صحيحة للعمود «${label}» — القيم المسموحة: ${allowed}`);
}
