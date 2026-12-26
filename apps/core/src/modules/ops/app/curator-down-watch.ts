import { incidentKey, type IncidentSinkPort } from './incident.js';
import type { JobClaimPort } from './job-claim.js';

/**
 * How old the oldest request of each queue of the curator may be (studio defaults, ruled for ENG-T8 P17.2b).
 * - `verification`: the curator takes a request within seconds, and a run is at most two rounds of two model calls of 3 minutes each, so an older one means that nothing works on it. It is half the 30
 *   minutes after which every waiting application pages on its own (`WIKI_COLD_STALL`).
 * - `inbox`: the back-office requests are read every 2 s, so one that is still pending after minutes is not being served. The urgent quarantine and the allow-list kill switch wait there.
 */
export const CURATOR_DOWN_AFTER_MS = { verification: 15 * 60_000, inbox: 5 * 60_000 } as const;
/** The page is raised at most once per this long and level (a staff member who resolves it while requests still wait sees it again after it). */
export const CURATOR_DOWN_COOLDOWN_MS = 60 * 60_000;

export type CuratorQueue = keyof typeof CURATOR_DOWN_AFTER_MS;
type Level = 'P0' | 'P1';
const LEVELS: readonly Level[] = ['P0', 'P1'];
const keyOf = (level: Level) => incidentKey('curator-down', level);
const claimOf = (level: Level): string => `curator-down-watch:${level.toLowerCase()}`;

export interface QueueBacklog {
  readonly pending: number;
  /** 0 when nothing is pending. */
  readonly oldestAgeS: number;
}

export interface CuratorBacklog {
  /** The Wiki verification requests a working curator would have answered by now or be working on. */
  readonly verification: QueueBacklog;
  /** The back-office and breaker requests the curator would still pick up. */
  readonly inbox: QueueBacklog & {
    /** The age of the oldest urgent quarantine among them, whatever else waits before it; 0 when none is pending. */
    readonly oldestUrgentAgeS: number;
  };
}

export interface CuratorBacklogSource {
  backlog(): Promise<CuratorBacklog>;
}

const lateQueues = (b: CuratorBacklog): readonly CuratorQueue[] =>
  (['verification', 'inbox'] as const).filter(
    (queue) => b[queue].oldestAgeS * 1_000 >= CURATOR_DOWN_AFTER_MS[queue],
  );

/**
 * The curator-down alarm (ADR-S-T8-16 Decision 3): the one alert for a wiki-curator that is stopped, cut off or stuck, the same on both targets because it reads the work left undone and nothing of the
 * platform. The curator has no listener and writes no ticket, so the core notices. P1; P0 when any urgent quarantine of the inbox is late, also behind an older request. It is one ticket: an open one cannot
 * change its priority, so when the level changes the ticket of the new level replaces the other. It closes by itself when no queue is late.
 */
export class CuratorDownWatch {
  constructor(
    private readonly d: {
      readonly source: CuratorBacklogSource;
      readonly incidents: IncidentSinkPort;
      readonly claims: JobClaimPort;
    },
  ) {}

  async run(): Promise<CuratorBacklog> {
    const backlog = await this.d.source.backlog();
    const late = lateQueues(backlog);
    if (late.length === 0) {
      for (const level of LEVELS) await this.close(level, 'BACKLOG_CLEARED');
      return backlog;
    }
    const level: Level = backlog.inbox.oldestUrgentAgeS * 1_000 >= CURATOR_DOWN_AFTER_MS.inbox ? 'P0' : 'P1';
    // The other level is closed only after THIS run raised: when the raise fails, or the claim is held by a run that ended before its raise, its ticket may be the only open one.
    if (await this.page(level, late, backlog))
      for (const other of LEVELS) if (other !== level) await this.close(other, 'LEVEL_CHANGED');
    return backlog;
  }

  /** True when this run raised the ticket; false while the claim of the level is held. */
  private async page(
    level: Level,
    late: readonly CuratorQueue[],
    { verification, inbox }: CuratorBacklog,
  ): Promise<boolean> {
    if (!(await this.d.claims.claim(claimOf(level), CURATOR_DOWN_COOLDOWN_MS))) return false;
    try {
      await this.d.incidents.raise({
        priority: level,
        category: 'CURATOR_DOWN',
        dedupeKey: keyOf(level),
        summary: {
          late,
          verificationPending: verification.pending,
          verificationOldestAgeS: verification.oldestAgeS,
          inboxPending: inbox.pending,
          inboxOldestAgeS: inbox.oldestAgeS,
        },
      });
      return true;
    } catch (error) {
      await this.d.claims.release(claimOf(level));
      throw error;
    }
  }

  private async close(level: Level, reason: 'BACKLOG_CLEARED' | 'LEVEL_CHANGED'): Promise<void> {
    await this.d.incidents.resolve(keyOf(level), reason);
    await this.d.claims.release(claimOf(level)); // the next outage pages at once, not an hour after the last one
  }
}
