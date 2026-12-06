import {
  addCounts,
  ageBand,
  attendanceRates,
  emptyCounts,
  employedOn,
  grossPay,
  monthStart,
  tenureBand,
  tenureYears,
  turnoverRate,
  wholeYears,
} from './hr-dashboard-math';

describe('hr dashboard math', () => {
  it('wholeYears counts a year only once the anniversary is reached', () => {
    expect(wholeYears('2000-06-15', '2026-06-14')).toBe(25);
    expect(wholeYears('2000-06-15', '2026-06-15')).toBe(26);
  });

  it('tenureYears: fractional years, null without hire date, never negative', () => {
    expect(tenureYears(null, '2026-12-06')).toBeNull();
    expect(tenureYears('2025-12-06', '2026-12-06')).toBe(1);
    expect(tenureYears('2027-01-01', '2026-12-06')).toBe(0);
  });

  it('age and tenure bands', () => {
    expect(ageBand(null, '2026-12-06')).toBe('unknown');
    expect(ageBand('2002-12-07', '2026-12-06')).toBe('lt25');
    expect(ageBand('2001-12-06', '2026-12-06')).toBe('a25_34');
    expect(ageBand('1960-01-01', '2026-12-06')).toBe('a55_plus');
    expect(tenureBand(null, '2026-12-06')).toBe('unknown');
    expect(tenureBand('2026-06-01', '2026-12-06')).toBe('lt1');
    expect(tenureBand('2020-01-01', '2026-12-06')).toBe('t5_10');
  });

  describe('employedOn', () => {
    const e = (
      hireDate: string | null,
      exitDate: string | null,
      status: string,
    ) => ({ hireDate, exitDate, status });
    it('needs to be hired on or before the day', () => {
      expect(employedOn(e('2026-11-01', null, 'active'), '2026-10-31')).toBe(
        false,
      );
      expect(employedOn(e('2026-11-01', null, 'active'), '2026-11-01')).toBe(
        true,
      );
    });
    it('the exit day is no longer employed', () => {
      expect(
        employedOn(e('2020-01-01', '2026-11-10', 'resigned'), '2026-11-09'),
      ).toBe(true);
      expect(
        employedOn(e('2020-01-01', '2026-11-10', 'resigned'), '2026-11-10'),
      ).toBe(false);
    });
    it('an unknown hire date counts as employed; a leaver without exit date never does', () => {
      expect(employedOn(e(null, null, 'on_leave'), '2026-01-01')).toBe(true);
      expect(
        employedOn(e('2020-01-01', null, 'terminated'), '2026-01-01'),
      ).toBe(false);
    });
  });

  it('turnoverRate = exits ÷ average headcount', () => {
    expect(turnoverRate(2, 10, 10)).toBe(20);
    expect(turnoverRate(1, 9, 11)).toBe(10);
    expect(turnoverRate(0, 0, 0)).toBeNull();
  });

  it('attendance rates are over working days; leave days are not absence', () => {
    const c = addCounts(emptyCounts(), {
      workingDays: 20,
      presentDays: 18,
      absentDays: 2,
      lateDays: 3,
      lateMinutes: 90,
      overtimeMinutes: 120,
      leaveDays: 5,
    });
    const r = attendanceRates(c);
    expect(r.attendanceRate).toBe(90);
    expect(r.absenceRate).toBe(10);
    expect(r.lateRate).toBe(16.67);
    expect(r.lateHours).toBe(1.5);
    expect(r.overtimeHours).toBe(2);
    expect(attendanceRates(emptyCounts()).attendanceRate).toBeNull();
  });

  it('grossPay adds every earning before deductions', () => {
    expect(
      grossPay({
        earnings: 5000,
        commissions: 300,
        lateCommissions: 50,
        manufacturingWages: 200,
        bonuses: 100,
      }),
    ).toBe(5650);
  });

  it('monthStart', () => {
    expect(monthStart('2026-11-17')).toBe('2026-11-01');
  });
});
