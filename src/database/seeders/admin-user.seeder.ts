import { DataSource } from 'typeorm';
import * as bcrypt from 'bcrypt';
import { User } from '../../modules/user/entities/user.entity';
import { Role } from '../../modules/role/entities/role.entity';
import { Branch } from '../../modules/branch/entities/branch.entity';
import { Seeder } from './seeder.interface';
import { seedConfig } from './seed.config';

/** Seeds the single administrator account (idempotent). */
export class AdminUserSeeder implements Seeder {
  readonly name = 'AdminUserSeeder';

  async run(dataSource: DataSource): Promise<void> {
    const userRepo = dataSource.getRepository(User);
    const roleRepo = dataSource.getRepository(Role);
    const branchRepo = dataSource.getRepository(Branch);

    // Any administrator already there → nothing to do (never reads the SEED_ADMIN_* values).
    const adminRole = await roleRepo.findOne({ where: { code: 'ADMIN' } });
    if (adminRole && (await userRepo.count({ where: { roleId: adminRole.id } }))) {
      return;
    }
    const admin = seedConfig.admin();
    const exists = await userRepo.findOne({
      where: [{ username: admin.username }, { email: admin.email }],
    });
    if (exists) {
      return;
    }

    const mainBranch = await branchRepo.findOne({ where: { isMain: true } });
    if (!adminRole || !mainBranch) {
      throw new Error('Roles and main branch must be seeded before the admin user');
    }

    await userRepo.save(
      userRepo.create({
        fullName: admin.fullName,
        username: admin.username,
        email: admin.email,
        password: await bcrypt.hash(admin.password, 10),
        roleId: adminRole.id,
        branches: [mainBranch],
        isActive: true,
        isLocked: false,
      }),
    );
    if (admin.generated) {
      // Shown ONCE — the only place it exists in plain text. Change it after the first login.
      // eslint-disable-next-line no-console
      console.log(`    admin user "${admin.username}" created — temporary password: ${admin.password}`);
    }
  }
}
