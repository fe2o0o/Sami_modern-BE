import { BadRequestException } from '@nestjs/common';
import { EntityManager } from 'typeorm';

/** One quantity to check: the line's own unit, else the product's unit. */
export interface QuantityLine {
  productId?: string | null;
  unitId?: string | null;
  quantity: number | string | null | undefined;
  productName?: string | null;
}

/**
 * QA A3: a unit can refuse fractions («قطعة», «طقم» …). Throws for the first
 * line whose quantity has a fraction while its unit — the line's own, else the
 * product's — has «يقبل الكسور» off. Units that allow decimals (the default) pass.
 */
export async function assertWholeQuantities(
  manager: EntityManager,
  lines: QuantityLine[],
): Promise<void> {
  const fractional = lines.filter((l) => {
    const q = Number(l.quantity) || 0;
    return l.productId && Math.abs(q - Math.round(q)) > 1e-9;
  });
  if (!fractional.length) return;

  const productIds = [...new Set(fractional.map((l) => l.productId!))];
  const products: { id: string; name: string; unit_id: string | null }[] =
    await manager.query(
      `SELECT id, name, unit_id FROM products WHERE id IN (${productIds.map(() => '?').join(',')})`,
      productIds,
    );
  const productById = new Map(products.map((p) => [p.id, p]));
  const unitIds = [
    ...new Set(
      fractional
        .map((l) => l.unitId || productById.get(l.productId!)?.unit_id)
        .filter((v): v is string => !!v),
    ),
  ];
  if (!unitIds.length) return;
  const units: { id: string; name: string }[] = await manager.query(
    `SELECT id, name FROM units WHERE allow_decimals = 0 AND id IN (${unitIds.map(() => '?').join(',')})`,
    unitIds,
  );
  const wholeOnly = new Map(units.map((u) => [u.id, u.name]));

  for (const l of fractional) {
    const unitId = l.unitId || productById.get(l.productId!)?.unit_id;
    const unitName = unitId ? wholeOnly.get(unitId) : undefined;
    if (unitName === undefined) continue;
    const name = l.productName || productById.get(l.productId!)?.name || '';
    throw new BadRequestException(
      `كمية «${name}» (${Number(l.quantity)}) يجب أن تكون عدداً صحيحاً — الوحدة «${unitName}» لا تقبل الكسور`,
    );
  }
}
