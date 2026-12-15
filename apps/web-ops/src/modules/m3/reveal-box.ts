import { useEffect, useState } from 'preact/hooks';
import { BREAK_GLASS_TTL_SECONDS, type Applicant360 } from './data';

/**
 * R7 H-1 / cycle-2 M-14: the break-glass time box is enforced ON THE CLIENT, not trusted to the re-read.
 *  - ONE box per applicant and grant (`grant_expires_at`, the grant's receipt), held in module memory for the session (cleared at sign-out,
 *    `resetRevealBoxes`): a remount, a return to the student or a re-reveal of a grant that is still running reuses the first box, so its
 *    remaining time only ever decreases; only a new SIGNED reveal (`armReveal`) may open a box for a different grant: a re-read never does;
 *  - the box ends at receipt + min(300 s, the server's remaining time by this clock, `grant_remaining_ms` when the 360 read carries it),
 *    measured on the MONOTONIC clock (`performance.now`): a wall clock that is behind cannot lengthen it, the DB-clock remainder (builder,
 *    pending) shortens it whenever a read reports less;
 *  - after the box ends the identity is masked locally whatever the server answers, and every unmasked answer for that grant is scrubbed
 *    from the query cache at once (`scrub`): nothing of it stays in memory, whatever the clocks say.
 */
export const TTL_MS = BREAK_GLASS_TTL_SECONDS * 1000;

/** The grant's remaining time as this client can know it: min(300 s, its expiry by this wall clock, the server's own remainder). */
export function grantRemainingMs(
  grantExpiresIso: string | undefined,
  wallNow: number,
  serverRemainingMs?: number,
): number {
  const wall = grantExpiresIso === undefined ? 0 : Date.parse(grantExpiresIso) - wallNow;
  const server =
    typeof serverRemainingMs === 'number' && Number.isFinite(serverRemainingMs)
      ? serverRemainingMs
      : Number.POSITIVE_INFINITY;
  return Math.max(0, Math.min(TTL_MS, Number.isFinite(wall) ? wall : 0, server));
}

/** The masked face shown after the box ended (no server value is kept on screen). */
export const HIDDEN_IDENTITY: Applicant360['identity'] = {
  full_name: 'hidden: the 5-minute grant ended',
  email: 'hidden',
  phone: 'hidden',
  date_of_birth: 'hidden',
};

interface Box {
  readonly grant: string;
  deadline: number;
  ended: boolean;
  /** The one re-read for the server's own masked face after the box ended (never a loop). */
  reread: boolean;
}
const boxes = new Map<string, Box>();
/** Applicants with a signed reveal since their last box was opened. */
const armed = new Set<string>();

/** The session ended: no box (and no deadline) of the previous operator survives. */
export function resetRevealBoxes(): void {
  boxes.clear();
  armed.clear();
}

/** A signed reveal was answered: the next answer may open a box for a NEW grant (the same grant keeps its first deadline). */
export function armReveal(applicantId: string): void {
  armed.add(applicantId);
}

/** The box of the grant this answer belongs to: opened at first receipt, shortened (never lengthened) by every later read. */
function boxFor(applicantId: string, data: Applicant360, now: number): Box {
  const grant = data.grant_expires_at ?? '';
  const remaining = grantRemainingMs(data.grant_expires_at, Date.now(), data.grant_remaining_ms);
  const known = boxes.get(applicantId);
  if (known !== undefined && (known.grant === grant || !armed.has(applicantId))) {
    // the same grant (remount, return, re-reveal of a running grant), or a re-read naming another grant without a signed reveal
    armed.delete(applicantId);
    if (known.grant === grant && now + remaining < known.deadline) known.deadline = now + remaining;
    return known;
  }
  armed.delete(applicantId);
  const box = { grant, deadline: now + remaining, ended: remaining <= 0, reread: false };
  boxes.set(applicantId, box);
  return box;
}

export function useRevealBox(
  applicantId: string,
  data: Applicant360 | undefined,
  scrub: () => void,
  refetch: () => void,
): { readonly revealed: boolean; readonly left: number } {
  const [now, setNow] = useState(() => performance.now());
  const unmasked = data !== undefined && !data.masked;
  // the monotonic clock read at render too: a re-render never shows a second past the box
  const t = Math.max(now, performance.now());
  const box = unmasked ? boxFor(applicantId, data, t) : null;
  if (box !== null && !box.ended && box.deadline <= t) box.ended = true;
  const live = box !== null && !box.ended;
  const left = live ? Math.max(0, Math.ceil((box.deadline - t) / 1000)) : 0;

  // the countdown: once a second, and again whenever the tab comes back (a background tab's timers are throttled)
  useEffect(() => {
    if (!live) return undefined;
    const tick = () => setNow(performance.now());
    const timer = setInterval(tick, 1000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [live]);

  // an unmasked answer for a grant whose box has ended leaves memory at once (a re-read, a Refresh, a remount)
  const stale = unmasked && !live;
  useEffect(() => {
    if (!stale || box === null) return;
    scrub();
    if (!box.reread) {
      box.reread = true;
      refetch();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the scrub is the caller's cache write for this applicant
  }, [stale, data]);

  return { revealed: live && left > 0, left };
}
