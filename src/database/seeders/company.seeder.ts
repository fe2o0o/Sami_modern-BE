import { DataSource } from 'typeorm';
import { Company } from '../../modules/company/entities/company.entity';
import { Seeder } from './seeder.interface';
import { seedConfig } from './seed.config';

/**
 * Ensures the single company record exists (idempotent).
 * The system is single-company, so this creates the one row if the table is empty.
 */
export class CompanySeeder implements Seeder {
  readonly name = 'CompanySeeder';

  async run(dataSource: DataSource): Promise<void> {
    const repo = dataSource.getRepository(Company);
    const count = await repo.count();
    if (count > 0) {
      return;
    }

    // The client's company comes from .env (SEED_COMPANY_*).
    const company = repo.create({
      ...seedConfig.company(),
      fiscalYearStart: '01-01',
      isActive: true,
    });

    await repo.save(company);
  }
}
