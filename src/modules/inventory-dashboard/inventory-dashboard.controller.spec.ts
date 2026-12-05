import { PERMISSIONS_KEY } from '../permissions/decorators/require-permissions.decorator';
import { DashboardController } from '../dashboard/dashboard.controller';
import { InventoryDashboardController } from './inventory-dashboard.controller';

const perms = (target: object, method: string): string[] | undefined =>
  Reflect.getMetadata(PERMISSIONS_KEY, (target as Record<string, unknown>)[method] as object) as string[] | undefined;

describe('InventoryDashboardController permissions', () => {
  it.each(['overview', 'stockLevels', 'movements', 'movementLog', 'valuation', 'replenishment', 'aging', 'turnover', 'warehouses'])(
    '%s requires stock.view',
    (method) => {
      expect(perms(InventoryDashboardController.prototype, method)).toEqual(['stock.view']);
    },
  );

  it.each([
    ['reconciliation', 'financial_center.view'],
    ['manufacturing', 'manufacturing.view'],
    ['adjustments', 'inventory_adjustments.view'],
  ])('%s requires stock.view and %s', (method, extra) => {
    expect(perms(InventoryDashboardController.prototype, method)).toEqual(['stock.view', extra]);
  });

  it('the old dashboard inventory endpoint now requires stock.view too', () => {
    expect(perms(DashboardController.prototype, 'inventory')).toEqual(['stock.view']);
    // the rest of the old dashboard stays open to every signed-in user
    expect(perms(DashboardController.prototype, 'sales')).toBeUndefined();
  });
});
