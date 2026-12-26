import type { ErasuresExport, ErasuresExportStorePort } from '@prometheus/infra-ports';
import {
  EXPORT_DUE_HOURS,
  EXPORT_WARNING_HOURS,
  encodeErasures,
  hoursSince,
  type ErasuresPayload,
} from '@prometheus/erasures-export';
import { incidentKey, type IncidentSinkPort, type JobClaimPort } from '../../ops/index.js';

/** What was erased and what waits to be, as one instant of the database saw it. */
export interface ErasuresSource {
  read(): Promise<ErasuresPayload>;
}

/** The store of the exports and what encrypts them. */
export interface ErasuresExportAccess {
  readonly store: ErasuresExportStorePort;
  readonly passphrase: string;
}

/** Reads the ledger and writes it as one new export. */
export async function writeErasuresExport(
  source: ErasuresSource,
  access: ErasuresExportAccess,
  at: Date,
): Promise<ErasuresExport> {
  const { name, bytes } = await encodeErasures(await source.read(), access.passphrase, at);
  await access.store.put(name, bytes);
  // the name holds whole seconds: so does the instant every reader takes from it
  return { name, createdAt: new Date(Math.floor(at.getTime() / 1_000) * 1_000).toISOString() };
}

const JOB = 'erasures-export';
const ALERT = 'erasures-export-stale';
/** After a failure the next replica or sweep tries again this much later, not every minute. */
export const EXPORT_RETRY_MS = 10 * 60_000;
export const EXPORT_ALERT_COOLDOWN_MS = 60 * 60_000;

/**
 * T8 P17.3: the daily export of the erasure ledger, a job of the core's sweep on both targets. A sweep writes one when the newest is more than a day old, which is also what a start after a longer stop
 * finds. Above 36 hours it pages P1 `ERASURES_EXPORT_STALE`; a fresh export closes the ticket. A store that does not answer is judged by the newest export this process has seen, and pages at once when
 * it has seen none: a folder that is not mounted must not look like a quiet day.
 */
export class ErasuresExporter {
  private newest: string | undefined;

  constructor(
    private readonly d: {
      /** Absent in the dev composition only. */
      readonly access: ErasuresExportAccess | undefined;
      readonly source: ErasuresSource;
      readonly claims: JobClaimPort;
      readonly incidents: IncidentSinkPort;
      readonly now: () => Date;
    },
  ) {}

  async run(): Promise<{ readonly exported?: string }> {
    const { access } = this.d;
    if (access === undefined) return {};
    try {
      this.newest = (await access.store.list()).at(-1)?.createdAt;
      if (this.ageHours() <= EXPORT_DUE_HOURS || !(await this.d.claims.claim(JOB, EXPORT_RETRY_MS)))
        return {};
      const written = await writeErasuresExport(this.d.source, access, this.d.now());
      this.newest = written.createdAt;
      return { exported: written.name };
    } finally {
      await this.judge();
    }
  }

  private ageHours(): number {
    return this.newest === undefined ? Number.POSITIVE_INFINITY : hoursSince(this.newest, this.d.now());
  }

  private async judge(): Promise<void> {
    const age = this.ageHours();
    const dedupeKey = incidentKey('erasures-export', 'stale');
    if (age <= EXPORT_WARNING_HOURS) {
      await this.d.incidents.resolve(dedupeKey, 'ERASURES_EXPORT_CURRENT');
    } else if (await this.d.claims.claim(ALERT, EXPORT_ALERT_COOLDOWN_MS)) {
      await this.d.incidents.raise({
        priority: 'P1',
        category: 'ERASURES_EXPORT_STALE',
        dedupeKey,
        summary: { newest: this.newest ?? null, ageHours: Number.isFinite(age) ? Math.floor(age) : null },
      });
    }
  }
}
