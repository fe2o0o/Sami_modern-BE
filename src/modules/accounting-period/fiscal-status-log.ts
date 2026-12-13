import { EntityManager } from 'typeorm';
import {
  FiscalStatusLog,
  FiscalStatusAction,
  FiscalStatusTarget,
} from './entities/fiscal-status-log.entity';

/** Record a close / reopen of a year or period (inside the caller's transaction). */
export function logFiscalStatus(
  manager: EntityManager,
  entry: {
    targetType: FiscalStatusTarget;
    targetId: string;
    fiscalYearId: string;
    action: FiscalStatusAction;
    reason?: string | null;
    actorId?: string | null;
    previousClosedBy?: string | null;
    previousClosedAt?: Date | null;
  },
): Promise<FiscalStatusLog> {
  const repo = manager.getRepository(FiscalStatusLog);
  return repo.save(
    repo.create({
      ...entry,
      reason: entry.reason?.trim() || null,
      actorId: entry.actorId ?? null,
      previousClosedBy: entry.previousClosedBy ?? null,
      previousClosedAt: entry.previousClosedAt ?? null,
    }),
  );
}
