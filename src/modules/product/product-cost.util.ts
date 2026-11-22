import { EntityManager, In } from 'typeorm';
import { Product } from './entities/product.entity';
import { WarehouseStock } from '../stock/entities/warehouse-stock.entity';

const round2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;

/**
 * The unit cost a product is valued at for ESTIMATES (a manufactured product's
 * estimated cost from its BOM): the weighted average of its regular stock across
 * all warehouses, else its fallback cost price when nothing is in stock.
 */
export async function productUnitCosts(manager: EntityManager, ids?: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (ids && !ids.length) return out;
  const products = await manager.getRepository(Product).find({
    where: ids ? { id: In(ids) } : {},
    select: { id: true, costPrice: true },
  });
  for (const p of products) out.set(p.id, Number(p.costPrice) || 0);
  const qb = manager
    .getRepository(WarehouseStock)
    .createQueryBuilder('ws')
    .select('ws.productId', 'productId')
    .addSelect('SUM(ws.quantity)', 'qty')
    .addSelect('SUM(ws.quantity * ws.avgCost)', 'value')
    .where('ws.quantity > 0')
    .groupBy('ws.productId');
  if (ids) qb.andWhere('ws.productId IN (:...ids)', { ids });
  for (const r of await qb.getRawMany<{ productId: string; qty: string; value: string }>()) {
    const qty = Number(r.qty) || 0;
    if (qty > 0) out.set(r.productId, round2((Number(r.value) || 0) / qty));
  }
  return out;
}

/** Estimated unit cost of a manufactured product: Σ component qty × unit cost + Σ stage unit wages. */
export async function estimateManufacturedCost(
  manager: EntityManager,
  components: { componentProductId: string; quantity: number }[],
  stages: { unitWage?: number | null }[],
): Promise<{ components: number; wages: number; total: number }> {
  const costs = await productUnitCosts(manager, [...new Set(components.map((c) => c.componentProductId))]);
  const comp = round2(components.reduce((s, c) => s + (Number(c.quantity) || 0) * (costs.get(c.componentProductId) ?? 0), 0));
  const wages = round2(stages.reduce((s, st) => s + (Number(st.unitWage) || 0), 0));
  return { components: comp, wages, total: round2(comp + wages) };
}
