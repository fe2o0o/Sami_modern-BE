import { PERMISSIONS_KEY } from '../permissions/decorators/require-permissions.decorator';
import { SalesDashboardController } from './sales-dashboard.controller';

/** Every endpoint is gated by the permission of the data it exposes (ALL keys required). */
describe('SalesDashboardController permissions', () => {
  const required = (handler: keyof SalesDashboardController) =>
    Reflect.getMetadata(PERMISSIONS_KEY, SalesDashboardController.prototype[handler]) as string[] | undefined;

  it.each([
    ['performance', ['sales_invoices.view']],
    ['products', ['sales_invoices.view']],
    ['activity', ['sales_invoices.view']],
    ['customers', ['sales_invoices.view', 'customers.view']],
    ['receivables', ['sales_invoices.view', 'customers.view']],
    ['deliveries', ['sales_deliveries.view']],
  ] as const)('%s requires %j', (handler, keys) => {
    expect(required(handler)).toEqual(keys);
  });
});
