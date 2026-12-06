import { PERMISSIONS_KEY } from '../permissions/decorators/require-permissions.decorator';
import {
  PURCHASE_DASHBOARD,
  PurchaseDashboardController,
} from './purchase-dashboard.controller';

/** Every endpoint needs the Purchases tab permission plus the permission of the data it exposes (ALL keys required). */
describe('PurchaseDashboardController permissions', () => {
  const required = (handler: keyof PurchaseDashboardController) =>
    Reflect.getMetadata(
      PERMISSIONS_KEY,
      PurchaseDashboardController.prototype[handler],
    ) as string[] | undefined;

  it.each([
    ['performance', [PURCHASE_DASHBOARD, 'purchase_invoices.view']],
    ['products', [PURCHASE_DASHBOARD, 'purchase_invoices.view']],
    ['activity', [PURCHASE_DASHBOARD, 'purchase_invoices.view']],
    [
      'suppliers',
      [PURCHASE_DASHBOARD, 'purchase_invoices.view', 'suppliers.view'],
    ],
    [
      'payables',
      [PURCHASE_DASHBOARD, 'purchase_invoices.view', 'suppliers.view'],
    ],
    [
      'returns',
      [PURCHASE_DASHBOARD, 'purchase_invoices.view', 'purchase_returns.view'],
    ],
  ] as const)('%s requires %j', (handler, keys) => {
    expect(required(handler)).toEqual(keys);
  });
});
