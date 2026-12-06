import { BadRequestException } from '@nestjs/common';
import { SpecFieldType } from './sales-contract.enum';

/** A template field as snapshotted into a specification version. */
export interface SpecFieldDef {
  key: string;
  labelAr: string;
  labelEn: string | null;
  type: SpecFieldType;
  required: boolean;
  options: { value: string; labelAr: string; labelEn?: string | null }[] | null;
  unit: string | null;
  validation: { min?: number; max?: number; maxLength?: number; pattern?: string } | null;
}

const TEXT_MAX = 2000;
const HEX = /^#[0-9a-f]{6}$/i;

const isEmpty = (v: unknown): boolean =>
  v === undefined || v === null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length);

/**
 * Keep only the snapshot's keys, coerce and validate each value by its type.
 * Empty values are dropped (required fields are checked separately, when the
 * contract is submitted — a draft may be incomplete).
 */
export function cleanSpecValues(fields: SpecFieldDef[], input: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const src = input ?? {};
  for (const f of fields) {
    const raw = src[f.key];
    if (isEmpty(raw)) continue;
    const bad = (msg: string): never => {
      throw new BadRequestException(`«${f.labelAr}»: ${msg}`);
    };
    switch (f.type) {
      case SpecFieldType.TEXT:
      case SpecFieldType.TEXTAREA: {
        const s = String(raw).trim();
        const max = f.validation?.maxLength ?? TEXT_MAX;
        if (s.length > max) bad(`الحد الأقصى ${max} حرف`);
        if (f.validation?.pattern && !new RegExp(f.validation.pattern).test(s)) bad('الصيغة غير صحيحة');
        out[f.key] = s;
        break;
      }
      case SpecFieldType.NUMBER: {
        const n = typeof raw === 'number' ? raw : Number(String(raw).replace(',', '.'));
        if (!Number.isFinite(n)) bad('يجب أن يكون رقماً');
        if (f.validation?.min !== undefined && n < f.validation.min) bad(`أقل قيمة ${f.validation.min}`);
        if (f.validation?.max !== undefined && n > f.validation.max) bad(`أكبر قيمة ${f.validation.max}`);
        out[f.key] = n;
        break;
      }
      case SpecFieldType.SELECT: {
        const s = String(raw);
        if (!(f.options ?? []).some((o) => o.value === s)) bad('اختيار غير موجود في القائمة');
        out[f.key] = s;
        break;
      }
      case SpecFieldType.MULTISELECT: {
        const arr = (Array.isArray(raw) ? raw : [raw]).map(String);
        const allowed = new Set((f.options ?? []).map((o) => o.value));
        if (arr.some((v) => !allowed.has(v))) bad('اختيار غير موجود في القائمة');
        out[f.key] = [...new Set(arr)];
        break;
      }
      case SpecFieldType.CHECKBOX:
        out[f.key] = raw === true || raw === 'true' || raw === 1;
        break;
      case SpecFieldType.COLOR: {
        const s = String(raw).trim();
        if (!HEX.test(s)) bad('لون غير صحيح (مثال #A0522D)');
        out[f.key] = s.toUpperCase();
        break;
      }
      case SpecFieldType.FILE: {
        // File references (ids of uploaded contract files) — files arrive in a later phase.
        const arr = (Array.isArray(raw) ? raw : [raw]).map(String).filter(Boolean);
        out[f.key] = arr;
        break;
      }
    }
  }
  return out;
}

/** Required fields without a value — what blocks submitting the contract. */
export function missingRequired(fields: SpecFieldDef[], values: Record<string, unknown>): SpecFieldDef[] {
  return fields.filter((f) => f.required && f.type !== SpecFieldType.CHECKBOX && isEmpty(values[f.key]));
}

/**
 * First draft of an item's specification from the invoice line's free-text
 * spec (only into the template's matching keys).
 */
export function prefillFromInvoiceLine(
  fields: SpecFieldDef[],
  line: { dimensions?: string | null; material?: string | null; color?: string | null; specifications?: string | null },
): Record<string, unknown> {
  const map: Record<string, string | null | undefined> = {
    dimensions: line.dimensions,
    materials: line.material,
    material: line.material,
    color_code: line.color,
    special_instructions: line.specifications,
  };
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    const v = map[f.key];
    if (v && v.trim() && (f.type === SpecFieldType.TEXT || f.type === SpecFieldType.TEXTAREA)) out[f.key] = v.trim();
  }
  // A colour written as a hex code on the invoice goes to the colour picker.
  const colorField = fields.find((f) => f.type === SpecFieldType.COLOR);
  if (colorField && line.color && HEX.test(line.color.trim())) out[colorField.key] = line.color.trim().toUpperCase();
  return out;
}
