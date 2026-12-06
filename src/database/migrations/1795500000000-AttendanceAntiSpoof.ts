import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Attendance anti fake-GPS. Additive only:
 *  - branches: attendance_network_mode (off | flag | require) + attendance_networks (IPs / CIDR);
 *  - attendance_punches: device_id, client_ip, suspicious (+ index), flags, flag review stamp.
 * Check-then-DDL (MySQL has no ADD COLUMN IF NOT EXISTS) — safe to re-run.
 */
export class AttendanceAntiSpoof1795500000000 implements MigrationInterface {
  name = 'AttendanceAntiSpoof1795500000000';

  public async up(q: QueryRunner): Promise<void> {
    const add = async (table: string, column: string, ddl: string) => {
      if (!(await q.hasColumn(table, column))) await q.query(`ALTER TABLE \`${table}\` ADD ${ddl}`);
    };
    await add('branches', 'attendance_network_mode', "`attendance_network_mode` varchar(10) NOT NULL DEFAULT 'off'");
    await add('branches', 'attendance_networks', '`attendance_networks` json NULL');
    await add('attendance_punches', 'device_id', '`device_id` varchar(64) NULL');
    await add('attendance_punches', 'client_ip', '`client_ip` varchar(64) NULL');
    await add('attendance_punches', 'suspicious', '`suspicious` tinyint NOT NULL DEFAULT 0');
    await add('attendance_punches', 'flags', '`flags` json NULL');
    await add('attendance_punches', 'flag_reviewed_at', '`flag_reviewed_at` datetime NULL');
    await add('attendance_punches', 'flag_reviewed_by_user_id', '`flag_reviewed_by_user_id` varchar(36) NULL');
    const [idx] = (await q.query(
      "SELECT COUNT(*) n FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'attendance_punches' AND index_name = 'IDX_attendance_punches_suspicious'",
    )) as { n: string }[];
    if (!Number(idx.n)) await q.query('CREATE INDEX `IDX_attendance_punches_suspicious` ON `attendance_punches` (`suspicious`)');
  }

  public async down(q: QueryRunner): Promise<void> {
    const [idx] = (await q.query(
      "SELECT COUNT(*) n FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'attendance_punches' AND index_name = 'IDX_attendance_punches_suspicious'",
    )) as { n: string }[];
    if (Number(idx.n)) await q.query('DROP INDEX `IDX_attendance_punches_suspicious` ON `attendance_punches`');
    for (const c of ['flag_reviewed_by_user_id', 'flag_reviewed_at', 'flags', 'suspicious', 'client_ip', 'device_id']) {
      if (await q.hasColumn('attendance_punches', c)) await q.query(`ALTER TABLE \`attendance_punches\` DROP COLUMN \`${c}\``);
    }
    for (const c of ['attendance_networks', 'attendance_network_mode']) {
      if (await q.hasColumn('branches', c)) await q.query(`ALTER TABLE \`branches\` DROP COLUMN \`${c}\``);
    }
  }
}
