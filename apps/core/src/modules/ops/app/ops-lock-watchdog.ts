import { incidentKey, type IncidentSinkPort } from './incident.js';

/**
 * The ops lock watchdog (ARCHITECT-D1-L0-RULING, generalised by ARCHITECT-P17-SPEC section 4). Any lock a session of the ops-api login keeps stops somebody: L0 every checkout, a campaign lock its buyers,
 * a row lock on a ticket the page about it. The login's own timeouts bound stuck code, not someone who sets them to 0. So the core looks at what that login holds every 5 s and ends a session when one of
 * two rules has held at five looks in a row over at least 20 s:
 *
 *   TRANSACTION  the same transaction, holding anything. An honest ops transaction is cut at 15 s by its own prelude.
 *   ADVISORY     the same session, holding an advisory lock at every look, whatever the transaction: a session-level lock outlives every transaction, and `pg_locks` does not tell such a holder that runs a
 *                statement now and then from a session that takes the lock anew each time. The price is accepted (R5-L1): an honest pooled session found with an advisory lock in five different
 *                transactions at five looks loses one request and pages a P1, whose `transactions` says so.
 *
 * What neither rule ends is the P0: a login that passes its locks from session to session, or takes short ones without a pause. It fires when the login held a lock in half the looks of five minutes.
 */
export const OPS_LOCK_WATCHDOG_INTERVAL_MS = 5_000;
/** The first look and four more, 5 s apart; and in case looks ever come closer together, also at least this long since the first. */
export const OPS_LOCK_HELD_SAMPLES = 5;
export const OPS_LOCK_HELD_MS = 20_000;
/** Five minutes of looks. */
export const OPS_LOCK_WINDOW_SAMPLES = 60;

/** A session of the ops-api login that holds a lock now (the one on its own virtual transaction id does not count: every transaction has it and it blocks nobody). */
export interface OpsLockHolder {
  readonly pid: number;
  /** The transaction the session is in, as the server names it (`pg_locks.virtualtransaction`): another for each transaction, and `<backend>/0` outside of one. */
  readonly transaction: string;
  /** One of its locks is an advisory lock: the only kind that can outlive a transaction. */
  readonly advisory: boolean;
}

export interface OpsLockHolders {
  holders(): Promise<readonly OpsLockHolder[]>;
  /** Ends the session if it still is such a holder; `false` when it is not any more. */
  terminate(pid: number): Promise<boolean>;
}

export interface OpsLockWatchdogDeps {
  readonly sessions: OpsLockHolders;
  readonly incidents: IncidentSinkPort;
  readonly now: () => Date;
  readonly log: (event: Record<string, unknown>) => void;
}

export type OpsLockRule = 'TRANSACTION' | 'ADVISORY';

/** Looks in a row at which one rule held. */
interface Streak {
  readonly samples: number;
  readonly firstSeenMs: number;
  /** The different transactions the looks found the session in. */
  readonly transactions: ReadonlySet<string>;
}

interface Watched {
  readonly transaction: string;
  readonly inTransaction: Streak;
  readonly withAdvisory: Streak | undefined;
}

const extended = (before: Streak | undefined, transaction: string, nowMs: number): Streak => ({
  samples: (before?.samples ?? 0) + 1,
  firstSeenMs: before?.firstSeenMs ?? nowMs,
  transactions: new Set(before?.transactions).add(transaction),
});

const watched = (before: Watched | undefined, holder: OpsLockHolder, nowMs: number): Watched => ({
  transaction: holder.transaction,
  inTransaction: extended(
    before?.transaction === holder.transaction ? before.inTransaction : undefined,
    holder.transaction,
    nowMs,
  ),
  withAdvisory: holder.advisory ? extended(before?.withAdvisory, holder.transaction, nowMs) : undefined,
});

const tooLong = (streak: Streak | undefined, nowMs: number): streak is Streak =>
  streak !== undefined &&
  streak.samples >= OPS_LOCK_HELD_SAMPLES &&
  nowMs - streak.firstSeenMs >= OPS_LOCK_HELD_MS;

/** When both rules are broken the page names ADVISORY: a session outside of any transaction that keeps a session-level lock shows the same `<backend>/0` at every look. */
function brokenRule(
  { inTransaction, withAdvisory }: Watched,
  nowMs: number,
): { readonly rule: OpsLockRule; readonly streak: Streak } | undefined {
  if (tooLong(withAdvisory, nowMs)) return { rule: 'ADVISORY', streak: withAdvisory };
  if (tooLong(inTransaction, nowMs)) return { rule: 'TRANSACTION', streak: inTransaction };
  return undefined;
}

interface Ended {
  readonly pid: number;
  readonly rule: OpsLockRule;
  readonly samples: number;
  readonly transactions: number;
}

export class OpsLockWatchdog {
  private sessions: ReadonlyMap<number, Watched> = new Map();
  private window: readonly boolean[] = [];

  constructor(private readonly d: OpsLockWatchdogDeps) {}

  /** One look. A look that fails throws and changes nothing: it neither ends a streak nor extends one. */
  async run(): Promise<{ readonly holders: number; readonly terminated: number }> {
    // a look is dated by its start: the schedule keeps those 5 s apart, so the fifth is 20 s after the first however long each took
    const nowMs = this.d.now().getTime();
    const holders = await this.d.sessions.holders();
    this.sessions = new Map(holders.map((h) => [h.pid, watched(this.sessions.get(h.pid), h, nowMs)]));
    this.window = [...this.window, holders.length > 0].slice(-OPS_LOCK_WINDOW_SAMPLES);
    // every session is ended before anything is paged: a raise can wait for a lock, and one of these sessions may hold it
    const ended = await this.endHolders(nowMs);
    await this.page(ended, nowMs);
    return { holders: holders.length, terminated: ended.length };
  }

  private async endHolders(nowMs: number): Promise<readonly Ended[]> {
    const ended: Ended[] = [];
    for (const [pid, session] of this.sessions) {
      const broken = brokenRule(session, nowMs);
      if (broken === undefined || !(await this.d.sessions.terminate(pid))) continue;
      const facts = {
        pid,
        rule: broken.rule,
        samples: broken.streak.samples,
        transactions: broken.streak.transactions.size,
      };
      this.d.log({ event: 'OPS_LOCK_HOLDER_TERMINATED', severity: 'P1', ...facts });
      ended.push(facts);
    }
    return ended;
  }

  /** Each page on its own: one that cannot be raised costs no other, and the look then fails with the first error. */
  private async page(ended: readonly Ended[], nowMs: number): Promise<void> {
    const failures: unknown[] = [];
    const attempt = (raise: () => Promise<void>): Promise<void> =>
      raise().catch((error: unknown) => void failures.push(error));
    for (const summary of ended)
      await attempt(() =>
        this.d.incidents.raise({
          priority: 'P1',
          category: 'OPS_LOCK_HOLDER_TERMINATED',
          // two core replicas that end the same holder page once; a pid the server hands out again later pages again
          dedupeKey: incidentKey('ops-lock-terminated', `${summary.pid}:${Math.floor(nowMs / 60_000)}`),
          summary,
        }),
      );
    await attempt(() => this.pageWhenHogged());
    if (failures.length > 0) throw failures[0];
  }

  private async pageWhenHogged(): Promise<void> {
    const heldSamples = this.window.filter(Boolean).length;
    if (heldSamples < OPS_LOCK_WINDOW_SAMPLES / 2) return;
    this.d.log({ event: 'OPS_LOCK_HOGGED', severity: 'P0', heldSamples });
    await this.d.incidents.raise({
      priority: 'P0',
      category: 'OPS_LOCK_HOGGED',
      dedupeKey: incidentKey('ops-lock-hogged', 'ops_api_server'),
      summary: { heldSamples, windowSamples: OPS_LOCK_WINDOW_SAMPLES },
    });
    this.window = []; // the next page needs a new half window
  }
}
