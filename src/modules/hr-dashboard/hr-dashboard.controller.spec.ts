import { PERMISSIONS_KEY } from '../permissions/decorators/require-permissions.decorator';
import { ALL_PERMISSION_KEYS } from '../permissions/permission.catalog';
import { HrDashboardController } from './hr-dashboard.controller';

const perms = (method: string): string[] | undefined =>
  Reflect.getMetadata(
    PERMISSIONS_KEY,
    (HrDashboardController.prototype as unknown as Record<string, object>)[
      method
    ],
  ) as string[] | undefined;

describe('HrDashboardController permissions', () => {
  it('hr_dashboard.view is in the permission catalog', () => {
    expect(ALL_PERMISSION_KEYS).toContain('hr_dashboard.view');
  });

  it.each([
    ['overview', 'hr.view'],
    ['workforce', 'hr.view'],
    ['lifecycle', 'hr.view'],
    ['attendance', 'attendance.view'],
    ['leaves', 'leaves.view'],
    ['payroll', 'payroll.view'],
  ])('%s requires hr_dashboard.view and %s', (method, extra) => {
    expect(perms(method)).toEqual(['hr_dashboard.view', extra]);
  });

  it('alerts requires hr_dashboard.view (each alert kind is checked inside)', () => {
    expect(perms('alerts')).toEqual(['hr_dashboard.view']);
  });

  describe('pay data is only passed on with its permissions', () => {
    const user = (permissions: string[]) =>
      ({ id: 'u', permissions, isSuperAdmin: false }) as never;
    const setup = () => {
      const hr = { overview: jest.fn(), alerts: jest.fn() };
      const att = { leaves: jest.fn() };
      const pay = { payroll: jest.fn() };
      const c = new HrDashboardController(
        hr as never,
        att as never,
        pay as never,
      );
      return { c, hr, pay };
    };

    it('overview leaves pay out without payroll.view', () => {
      const { c, hr } = setup();
      c.overview({} as never, null, user(['hr_dashboard.view', 'hr.view']));
      expect(hr.overview).toHaveBeenCalledWith({}, null, {
        attendance: false,
        payroll: false,
      });
    });

    it('per-employee pay needs hr_salary.view; advances need advances.view', () => {
      const { c, pay } = setup();
      c.payroll({} as never, null, user(['payroll.view']));
      expect(pay.payroll).toHaveBeenLastCalledWith({}, null, {
        perEmployee: false,
        advances: false,
      });
      c.payroll(
        {} as never,
        null,
        user(['payroll.view', 'hr_salary.view', 'advances.view']),
      );
      expect(pay.payroll).toHaveBeenLastCalledWith({}, null, {
        perEmployee: true,
        advances: true,
      });
    });

    it('alerts: payroll alerts only with payroll.view', () => {
      const { c, hr } = setup();
      c.alerts({} as never, null, user(['hr_dashboard.view', 'leaves.view']));
      expect(hr.alerts).toHaveBeenCalledWith({}, null, {
        hr: false,
        attendance: false,
        leaves: true,
        requests: false,
        documents: false,
        payroll: false,
      });
    });
  });
});
