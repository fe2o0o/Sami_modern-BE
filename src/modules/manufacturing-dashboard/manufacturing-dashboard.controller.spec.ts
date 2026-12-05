import { PERMISSIONS_KEY } from '../permissions/decorators/require-permissions.decorator';
import { ManufacturingDashboardController } from './manufacturing-dashboard.controller';

const perms = (method: string): string[] | undefined =>
  Reflect.getMetadata(PERMISSIONS_KEY, (ManufacturingDashboardController.prototype as unknown as Record<string, object>)[method]) as string[] | undefined;

describe('ManufacturingDashboardController permissions', () => {
  it.each(['overview', 'orders', 'products', 'costs', 'materials', 'partners'])('%s requires manufacturing.view', (method) => {
    expect(perms(method)).toEqual(['manufacturing.view']);
  });
});
