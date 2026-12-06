import { randomBytes } from 'crypto';

/**
 * Client-specific seed values, read from the checkout's `.env` (SEED_*), so a new
 * client's server is seeded with ITS company and admin — nothing in the code is
 * tied to one client. Values are needed only when the row is first created
 * (company, admin); re-running the seed on an existing database never reads them.
 *
 * Outside development a missing required value stops the seed with a clear
 * message instead of silently falling back to another client's data.
 */
const DEV_DEFAULTS: Record<string, string> = {
  SEED_COMPANY_CODE: 'SAMI-001',
  SEED_COMPANY_NAME: 'سامي للأثاث',
  SEED_COMPANY_NAME_EN: 'Sami Furniture',
  SEED_COMPANY_LEGAL_NAME: 'شركة سامي للأثاث',
  SEED_ADMIN_EMAIL: 'admin@samy.com',
  SEED_ADMIN_PASSWORD: 'Admin@123',
  SEED_DEMO_DATA: 'true',
};

const isDev = () => (process.env.NODE_ENV ?? 'development') === 'development';

function read(key: string, fallback?: string): string | undefined {
  const v = process.env[key]?.trim();
  if (v) return v;
  if (isDev() && DEV_DEFAULTS[key] !== undefined) return DEV_DEFAULTS[key];
  return fallback;
}

function required(key: string): string {
  const v = read(key);
  if (!v) throw new Error(`${key} is missing in .env — set it before seeding a new database (see .env.example «SEED»).`);
  return v;
}

export const seedConfig = {
  company: () => ({
    code: required('SEED_COMPANY_CODE'),
    name: required('SEED_COMPANY_NAME'),
    nameEn: read('SEED_COMPANY_NAME_EN') ?? null,
    legalName: read('SEED_COMPANY_LEGAL_NAME') ?? null,
    currency: read('SEED_CURRENCY', 'EGP')!,
    country: read('SEED_COUNTRY', 'مصر')!,
    timezone: read('SEED_TIMEZONE', 'Africa/Cairo')!,
    language: read('SEED_LANGUAGE', 'ar')!,
  }),
  currency: () => read('SEED_CURRENCY', 'EGP')!,
  country: () => read('SEED_COUNTRY', 'مصر')!,
  admin: () => {
    const given = read('SEED_ADMIN_PASSWORD');
    return {
      username: read('SEED_ADMIN_USERNAME', 'admin')!,
      email: required('SEED_ADMIN_EMAIL'),
      fullName: read('SEED_ADMIN_NAME', 'مدير النظام')!,
      // No password in .env → a random one, printed once by the admin seeder.
      password: given ?? randomBytes(9).toString('base64url'),
      generated: !given,
    };
  },
  /** Demo brands etc. — off for a real client unless asked for. */
  demoData: () => read('SEED_DEMO_DATA', 'false') === 'true',
};
