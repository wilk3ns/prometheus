import { incidentKey, type IncidentSinkPort } from './incident.js';
import type { JobClaimPort } from './job-claim.js';

/**
 * How old the oldest unanswered verification request may be. The curator takes a request within seconds, and a run is at most two rounds of two model calls of 3 minutes each, so an older one means
 * that nothing works on it. It is half the 30 minutes after which every waiting application pages on its own (`WIKI_COLD_STALL`).
 */
export const CURATOR_DOWN_AFTER_MS = 15 * 60_000;
/** The page is raised at most once per this long (a staff member who resolves it while requests still wait sees it again after it). */
export const CURATOR_DOWN_COOLDOWN_MS = 60 * 60_000;
const JOB = 'curator-down-watch';
const KEY = incidentKey('curator-down', 'wiki-verification');

export interface VerificationBacklog {
  readonly pending: number;
  /** 0 when nothing is pending. */
  readonly oldestAgeS: number;
}

export interface VerificationBacklogSource {
  /** The Wiki verification requests a working curator would have answered by now or be working on. */
  backlog(): Promise<VerificationBacklog>;
}

/**
 * The curator-down alarm (ADR-S-T8-16 Decision 3): the one alert for a wiki-curator that is stopped, cut off or stuck, the same on both targets because it reads the work left undone and nothing of the
 * platform. The curator has no listener and writes no ticket, so the core notices. The ticket closes by itself when the backlog is gone.
 */
export class CuratorDownWatch {
  constructor(
    private readonly d: {
      readonly source: VerificationBacklogSource;
      readonly incidents: IncidentSinkPort;
      readonly claims: JobClaimPort;
    },
  ) {}

  async run(): Promise<VerificationBacklog> {
    const backlog = await this.d.source.backlog();
    if (backlog.oldestAgeS * 1_000 < CURATOR_DOWN_AFTER_MS) {
      await this.d.incidents.resolve(KEY, 'BACKLOG_CLEARED');
      await this.d.claims.release(JOB); // the next outage pages at once, not an hour after the last one
    } else if (await this.d.claims.claim(JOB, CURATOR_DOWN_COOLDOWN_MS)) {
      try {
        await this.d.incidents.raise({
          priority: 'P1',
          category: 'CURATOR_DOWN',
          dedupeKey: KEY,
          summary: backlog,
        });
      } catch (error) {
        await this.d.claims.release(JOB);
        throw error;
      }
    }
    return backlog;
  }
}
