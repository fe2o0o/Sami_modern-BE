import { PERMISSIONS_KEY } from '../permissions/decorators/require-permissions.decorator';
import { PurchaseDashboardController } from './purchase-dashboard.controller';

/** Every endpoint is gated by the permission of the data it exposes (ALL keys required). */
describe('PurchaseDashboardController permissions', () => {
  const required = (handler: keyof PurchaseDashboardController) =>
    Reflect.getMetadata(PERMISSIONS_KEY, PurchaseDashboardController.prototype[handler]) as string[] | undefined;

  it.each([
    ['performance', ['purchase_invoices.view']],
    ['products', ['purchase_invoices.view']],
    ['activity', ['purchase_invoices.view']],
    ['suppliers', ['purchase_invoices.view', 'suppliers.view']],
    ['payables', ['purchase_invoices.view', 'suppliers.view']],
    ['returns', ['purchase_invoices.view', 'purchase_returns.view']],
  ] as const)('%s requires %j', (handler, keys) => {
    expect(required(handler)).toEqual(keys);
  });
});
