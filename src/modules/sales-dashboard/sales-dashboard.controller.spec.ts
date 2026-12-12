import { PERMISSIONS_KEY } from '../permissions/decorators/require-permissions.decorator';
import {
  SALES_DASHBOARD,
  SalesDashboardController,
} from './sales-dashboard.controller';

/** Every endpoint needs the Sales tab permission plus the permission of the data it exposes (ALL keys required). */
describe('SalesDashboardController permissions', () => {
  const required = (handler: keyof SalesDashboardController) =>
    Reflect.getMetadata(
      PERMISSIONS_KEY,
      SalesDashboardController.prototype[handler],
    ) as string[] | undefined;

  it.each([
    ['performance', [SALES_DASHBOARD, 'sales_invoices.view']],
    ['products', [SALES_DASHBOARD, 'sales_invoices.view']],
    ['activity', [SALES_DASHBOARD, 'sales_invoices.view']],
    ['customers', [SALES_DASHBOARD, 'sales_invoices.view', 'customers.view']],
    ['receivables', [SALES_DASHBOARD, 'sales_invoices.view', 'customers.view']],
    ['deliveries', [SALES_DASHBOARD, 'sales_deliveries.view']],
    ['returns', [SALES_DASHBOARD, 'sales_invoices.view', 'sales_returns.view']],
  ] as const)('%s requires %j', (handler, keys) => {
    expect(required(handler)).toEqual(keys);
  });
});
