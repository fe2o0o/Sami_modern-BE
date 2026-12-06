import { DataSource } from 'typeorm';
import { AttendanceCalcService } from './attendance-calc.service';
import { AttendanceShift } from './entities/attendance-shift.entity';
import { PunchStatus, PunchType } from './attendance.enum';
import { cairoToUtc } from './attendance-time.util';

type Punch = { workDate: string; punchType: PunchType; punchedAt: Date; status: PunchStatus };

function service(punches: Punch[]) {
  const accepted = (w: { workDate: string; status: PunchStatus }) => punches.filter((p) => p.workDate === w.workDate && p.status === w.status);
  const repo = {
    count: async ({ where }: { where: { workDate: string; status: PunchStatus } }) => accepted(where).length,
    findOne: async ({ where }: { where: { workDate: string; status: PunchStatus } }) =>
      accepted(where).sort((a, b) => b.punchedAt.getTime() - a.punchedAt.getTime())[0] ?? null,
  };
  return new AttendanceCalcService({ getRepository: () => repo } as unknown as DataSource);
}

const shift = (startTime: string, endTime: string) => ({ startTime, endTime }) as AttendanceShift;
const day = shift('10:00', '22:00');
const at = (date: string, time: string) => cairoToUtc(date, time);
const inAt = (date: string, time: string, workDate = date): Punch => ({ workDate, punchType: PunchType.IN, punchedAt: at(date, time), status: PunchStatus.ACCEPTED });
const outAt = (date: string, time: string, workDate = date): Punch => ({ workDate, punchType: PunchType.OUT, punchedAt: at(date, time), status: PunchStatus.ACCEPTED });

describe('workDateForPunch — leaving after midnight on a day shift', () => {
  it('closes yesterday\'s open check-in (00:30 → yesterday)', async () => {
    const s = service([inAt('2026-12-05', '10:02')]);
    expect(await s.workDateForPunch('e', day, at('2026-12-06', '00:30'))).toBe('2026-12-05');
  });

  it('a new day when yesterday was already checked out', async () => {
    const s = service([inAt('2026-12-05', '10:02'), outAt('2026-12-05', '22:05')]);
    expect(await s.workDateForPunch('e', day, at('2026-12-06', '00:30'))).toBe('2026-12-06');
  });

  it('a new day after the early-morning window (or close to the next shift)', async () => {
    const s = service([inAt('2026-12-05', '10:02')]);
    expect(await s.workDateForPunch('e', day, at('2026-12-06', '09:30'))).toBe('2026-12-06');
    const early = service([inAt('2026-12-05', '06:00')]);
    expect(await early.workDateForPunch('e', shift('06:00', '14:00'), at('2026-12-06', '05:10'))).toBe('2026-12-06');
  });

  it('a new day when the open check-in is too old', async () => {
    const s = service([inAt('2026-12-05', '03:00')]);
    expect(await s.workDateForPunch('e', day, at('2026-12-06', '00:30'))).toBe('2026-12-06');
  });

  it('a new day once today already has a punch', async () => {
    const s = service([inAt('2026-12-05', '10:02'), inAt('2026-12-06', '00:10')]);
    expect(await s.workDateForPunch('e', day, at('2026-12-06', '00:30'))).toBe('2026-12-06');
  });

  it('overnight shifts keep their rule', async () => {
    const s = service([]);
    expect(await s.workDateForPunch('e', shift('20:00', '04:00'), at('2026-12-06', '03:00'))).toBe('2026-12-05');
  });

  it('works without a shift', async () => {
    const s = service([inAt('2026-12-05', '12:00')]);
    expect(await s.workDateForPunch('e', null, at('2026-12-06', '01:00'))).toBe('2026-12-05');
  });
});
