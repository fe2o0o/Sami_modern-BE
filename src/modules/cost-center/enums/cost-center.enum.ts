/**
 * What a cost center does — drives grouping in the reports:
 *  - PRODUCTION: internal workshops (carpentry, painting…) and external manufacturing
 *  - SALES: showrooms / branches that sell
 *  - SERVICE: supporting units (stores, transport & installation, maintenance)
 *  - ADMIN: general management
 */
export enum CostCenterType {
  PRODUCTION = 'production',
  SALES = 'sales',
  SERVICE = 'service',
  ADMIN = 'admin',
}

export const COST_CENTER_TYPE_LABELS: Record<CostCenterType, string> = {
  [CostCenterType.PRODUCTION]: 'إنتاج',
  [CostCenterType.SALES]: 'بيع',
  [CostCenterType.SERVICE]: 'خدمات مساندة',
  [CostCenterType.ADMIN]: 'إداري',
};
