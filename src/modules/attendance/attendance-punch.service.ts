import { BadRequestException, Injectable } from '@nestjs/common';
import { DataSource, Not } from 'typeorm';
import { Branch } from '../branch/entities/branch.entity';
import { Employee } from '../employee/entities/employee.entity';
import { AttendancePunch } from './entities/attendance-punch.entity';
import { AttendanceCalcService } from './attendance-calc.service';
import { AttendanceNetworkMode, PunchSource, PunchStatus, PunchType } from './attendance.enum';
import { ipInNetworks, normalizeIp } from './attendance-network.util';
import { cairoParts, distanceMeters } from './attendance-time.util';
import { EmployeeAppPunchDto } from './dto/employee-app.dto';
import { PayrollNotifications } from '../notification/producers/payroll.notifications';

/** GPS readings less accurate than this are refused (metres) — env ATTENDANCE_MAX_ACCURACY_M. */
export const maxAccuracyM = (): number => Number(process.env.ATTENDANCE_MAX_ACCURACY_M) || 100;
/** A second tap within this many seconds is ignored. */
const DOUBLE_TAP_SECONDS = 60;
/** Exact-same GPS as an earlier punch within this many days ⇒ likely a fake-location app. */
const SAME_FIX_LOOKBACK_DAYS = 60;
/** Faster than this between two punches (and farther than MIN_JUMP_M) ⇒ impossible travel. */
const MAX_SPEED_KMH = 150;
const MIN_JUMP_M = 2000;
const TRAVEL_LOOKBACK_HOURS = 12;
const round7 = (v: number) => Math.round(v * 1e7) / 1e7;

export interface BranchPoint {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  radius: number;
  networkMode: AttendanceNetworkMode;
  networks: string[];
}

@Injectable()
export class AttendancePunchService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly calc: AttendanceCalcService,
    private readonly notify: PayrollNotifications,
  ) {}

  /** Branches the employee may check in at: their own, or every branch when they serve all. Only located ones. */
  async branchesFor(employeeId: string): Promise<{ all: { id: string; name: string; located: boolean }[]; points: BranchPoint[] }> {
    const own: { branch_id: string }[] = await this.dataSource.query('SELECT branch_id FROM employee_branches WHERE employee_id = ?', [employeeId]);
    const qb = this.dataSource.getRepository(Branch).createQueryBuilder('b').where('b.isActive = 1');
    if (own.length) qb.andWhere('b.id IN (:...ids)', { ids: own.map((r) => r.branch_id) });
    const rows = await qb.orderBy('b.name', 'ASC').getMany();
    const points = rows
      .filter((b) => b.latitude !== null && b.longitude !== null)
      .map((b) => ({
        id: b.id,
        name: b.name,
        latitude: Number(b.latitude),
        longitude: Number(b.longitude),
        radius: Number(b.attendanceRadiusM) || 100,
        networkMode: (b.attendanceNetworkMode as AttendanceNetworkMode) || AttendanceNetworkMode.OFF,
        networks: b.attendanceNetworks ?? [],
      }));
    return { all: rows.map((b) => ({ id: b.id, name: b.name, located: points.some((p) => p.id === b.id) })), points };
  }

  /** What the next tap does today: check in, or check out of the open check-in. */
  async nextType(employeeId: string, workDate: string): Promise<PunchType> {
    const last = await this.dataSource.getRepository(AttendancePunch).findOne({
      where: { employeeId, workDate, status: PunchStatus.ACCEPTED },
      order: { punchedAt: 'DESC' },
    });
    return last?.punchType === PunchType.IN ? PunchType.OUT : PunchType.IN;
  }

  /**
   * A check-in / check-out from the employee app. The time is the server's; the
   * location must be inside the geofence of one of the employee's branches.
   * Refused attempts are stored (status «rejected») so HR can review them.
   *
   * Anti fake-GPS: the phone's coordinates can be faked, its network address
   * cannot — a branch can require (or flag) check-ins from its own network, and
   * accepted punches with fake-location signs are flagged «suspicious» for HR.
   */
  async punchFromApp(employee: Employee, dto: EmployeeAppPunchDto, ip?: string | null) {
    const now = new Date();
    const shift = await this.calc.shiftFor(employee.shiftId);
    const workDate = await this.calc.workDateForPunch(employee.id, shift, now);
    const repo = this.dataSource.getRepository(AttendancePunch);

    const recent = await repo
      .createQueryBuilder('p')
      .where('p.employeeId = :e', { e: employee.id })
      .andWhere('p.status = :s', { s: PunchStatus.ACCEPTED })
      .andWhere('p.punchedAt >= :t', { t: new Date(now.getTime() - DOUBLE_TAP_SECONDS * 1000) })
      .getCount();
    if (recent) throw new BadRequestException('تم تسجيل بصمتك منذ لحظات — انتظر دقيقة قبل المحاولة مرة أخرى');

    const punchType = await this.nextType(employee.id, workDate);
    const local = cairoParts(now);
    const base: Partial<AttendancePunch> = {
      employeeId: employee.id,
      punchType,
      punchedAt: now,
      workDate,
      localTime: local.time,
      source: PunchSource.MOBILE,
      latitude: dto.latitude,
      longitude: dto.longitude,
      accuracyM: dto.accuracy ?? null,
      shiftId: shift?.id ?? null,
      deviceInfo: dto.deviceInfo?.slice(0, 255) ?? null,
      deviceId: dto.deviceId ?? null,
      clientIp: normalizeIp(ip) ?? ip?.slice(0, 64) ?? null,
    };

    const reject = async (reason: string, near?: { b: BranchPoint; d: number }) => {
      await repo.save(
        repo.create({
          ...base,
          status: PunchStatus.REJECTED,
          rejectReason: reason,
          branchId: near?.b.id ?? null,
          branchName: near?.b.name ?? null,
          distanceM: near ? Math.round(near.d) : null,
        }),
      );
      this.notify.punchRejected(employee.id, punchType, reason, near?.b.id ?? null);
      throw new BadRequestException(reason);
    };

    const { points } = await this.branchesFor(employee.id);
    if (!points.length) return reject('لم يتم تحديد موقع فرعك على الخريطة بعد — تواصل مع الموارد البشرية');

    const measured = points
      .map((b) => ({ b, d: distanceMeters(dto.latitude, dto.longitude, b.latitude, b.longitude) }))
      .sort((x, y) => x.d - y.d);
    const nearest = measured[0];

    // The accepted GPS accuracy follows the branch radius HR sets (a 200 m radius
    // accepts readings up to ±200 m); ATTENDANCE_MAX_ACCURACY_M is only the floor.
    const max = Math.max(maxAccuracyM(), nearest.b.radius);
    if (dto.accuracy !== undefined && dto.accuracy > max) {
      return reject(`دقة الموقع ضعيفة (${Math.round(dto.accuracy)} م، المسموح ${Math.round(max)} م) — فعّل الـ GPS وحاول في مكان مفتوح`, nearest);
    }

    const inside = measured.find((m) => m.d <= m.b.radius);
    if (!inside) {
      return reject(`أنت خارج نطاق الفرع — أقرب فرع «${nearest.b.name}» على بُعد ${Math.round(nearest.d)} م`, nearest);
    }

    // Branch network: a faked GPS does not move the phone onto the branch Wi-Fi.
    const flags: string[] = [];
    const net = inside.b;
    if (net.networkMode !== AttendanceNetworkMode.OFF && net.networks.length) {
      const onNetwork = ipInNetworks(base.clientIp, net.networks);
      if (!onNetwork && net.networkMode === AttendanceNetworkMode.REQUIRE) {
        return reject(`اتصل بشبكة الفرع «${net.name}» (الواي فاي) لتسجيل البصمة`, inside);
      }
      if (!onNetwork) flags.push(`خارج شبكة الفرع «${net.name}» (IP ${base.clientIp ?? '—'})`);
    }
    flags.push(...(await this.spoofSigns(employee.id, workDate, now, dto)));

    const saved = await repo.save(
      repo.create({
        ...base,
        status: PunchStatus.ACCEPTED,
        branchId: inside.b.id,
        branchName: inside.b.name,
        distanceM: Math.round(inside.d),
        suspicious: flags.length > 0,
        flags: flags.length ? flags : null,
      }),
    );
    // The employee is not told (it would teach how to dodge the checks) — HR is.
    if (flags.length) this.notify.punchSuspicious(saved.id, employee.id, punchType, flags, inside.b.id);
    return saved;
  }

  /** Fake-location signs on an otherwise valid punch (each one is a reason shown to HR). */
  private async spoofSigns(employeeId: string, workDate: string, now: Date, dto: EmployeeAppPunchDto): Promise<string[]> {
    const signs: string[] = [];
    const repo = this.dataSource.getRepository(AttendancePunch);
    const lat = round7(dto.latitude);
    const lng = round7(dto.longitude);

    if (dto.accuracy === undefined || dto.accuracy === null) signs.push('الجهاز لم يرسل دقة الموقع');

    // Real GPS never repeats to the 7th decimal; fake-location apps replay one point.
    const since = new Date(now.getTime() - SAME_FIX_LOOKBACK_DAYS * 86400_000);
    const same = await repo
      .createQueryBuilder('p')
      .where('p.employeeId = :e', { e: employeeId })
      .andWhere('p.source = :src', { src: PunchSource.MOBILE })
      .andWhere('p.punchedAt >= :since', { since })
      .andWhere('p.latitude = :lat AND p.longitude = :lng', { lat, lng })
      .orderBy('p.punchedAt', 'DESC')
      .getOne();
    if (same) signs.push(`نفس الإحداثيات بالضبط لبصمة سابقة (${same.workDate} ${same.localTime.slice(0, 5)}) — علامة على برنامج موقع وهمي`);

    // Impossible travel since the employee's previous app punch (any status).
    const prev = await repo
      .createQueryBuilder('p')
      .where('p.employeeId = :e', { e: employeeId })
      .andWhere('p.source = :src', { src: PunchSource.MOBILE })
      .andWhere('p.latitude IS NOT NULL')
      .andWhere('p.punchedAt >= :t', { t: new Date(now.getTime() - TRAVEL_LOOKBACK_HOURS * 3600_000) })
      .orderBy('p.punchedAt', 'DESC')
      .getOne();
    if (prev && prev.latitude !== null && prev.longitude !== null) {
      const meters = distanceMeters(lat, lng, Number(prev.latitude), Number(prev.longitude));
      const hours = Math.max((now.getTime() - new Date(prev.punchedAt).getTime()) / 3600_000, 1 / 60);
      const kmh = meters / 1000 / hours;
      if (meters > MIN_JUMP_M && kmh > MAX_SPEED_KMH) {
        signs.push(`انتقال غير منطقي: ${(meters / 1000).toFixed(1)} كم خلال ${Math.max(1, Math.round(hours * 60))} دقيقة منذ آخر محاولة`);
      }
    }

    // One phone punching for several employees the same day.
    if (dto.deviceId) {
      const other = await repo.findOne({
        where: { deviceId: dto.deviceId, workDate, employeeId: Not(employeeId), source: PunchSource.MOBILE },
        relations: { employee: true },
      });
      if (other) signs.push(`نفس الجهاز سجّل بصمة اليوم لموظف آخر (${other.employee?.name ?? '—'})`);
    }
    return signs;
  }
}
