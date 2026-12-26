import { signatureAge } from '@prometheus/contracts';
import type { ScannerStatusPort } from '@prometheus/infra-ports';
import { incidentKey, type IncidentSinkPort } from './incident.js';
import type { JobClaimPort } from './job-claim.js';

/** A page about old signatures is raised at most once per this long (a staff member who resolves it while they are still old sees it again after it). */
export const SIGNATURE_WATCH_COOLDOWN_MS = 60 * 60_000;
const JOB = 'scanner-signature-watch';

/**
 * T8 P6-4: the alert on the age of the malware signatures (P2 after 3 days, P1 after 7; `signatureAge`). The open-ticket dedupe keeps one ticket per level; fresh signatures close them by themselves.
 * An unknown age raises nothing (the pipeline being down is its own, visible failure: no document is accepted then).
 */
export class SignatureWatch {
  constructor(
    private readonly deps: {
      readonly scanner: ScannerStatusPort | undefined;
      readonly incidents: IncidentSinkPort;
      readonly claims: JobClaimPort;
      readonly now: () => Date;
    },
  ) {}

  async run(): Promise<{ readonly signatureAgeDays?: number }> {
    const database = await this.deps.scanner?.signatureDatabase();
    if (database === undefined) return {};
    const { days, level } = signatureAge(database.builtAt, this.deps.now());
    if (level === 'CURRENT') {
      await this.deps.incidents.resolve(incidentKey('scanner-signatures', 'P2'), 'SIGNATURES_CURRENT');
      await this.deps.incidents.resolve(incidentKey('scanner-signatures', 'P1'), 'SIGNATURES_CURRENT');
    } else if (await this.deps.claims.claim(JOB, SIGNATURE_WATCH_COOLDOWN_MS)) {
      const priority = level === 'PAGE' ? 'P1' : 'P2';
      await this.deps.incidents.raise({
        priority,
        category: 'SCANNER_SIGNATURES_STALE',
        dedupeKey: incidentKey('scanner-signatures', priority),
        summary: { databaseVersion: database.version, ageDays: days },
      });
    }
    return { signatureAgeDays: days };
  }
}
