import { useEffect, useState } from 'preact/hooks';
import { BREAK_GLASS_TTL_SECONDS, type Applicant360 } from './data';

/**
 * R7 H-1: the break-glass time box is enforced ON THE CLIENT, not trusted to the re-read. The box starts when an unmasked answer is
 * received and ends at receipt + min(300 s, the server's remaining time by this clock), measured on the MONOTONIC clock (`performance.now`):
 * a wall clock that is behind cannot lengthen it (capped at 300 s), one that is ahead only shortens it. After the box ends the identity is
 * masked locally whatever the server answers, and an unmasked re-read is never shown again in this view (only a new signed reveal re-arms it).
 */
export const TTL_MS = BREAK_GLASS_TTL_SECONDS * 1000;
/** Re-reads after the box ended while the server still answers unmasked (its grant lives on the DB clock a little longer). */
export const REPOLL_MS = 2000;
export const REPOLL_MAX = 5;

export function boxDeadline(
  receivedAt: number,
  grantExpiresIso: string | undefined,
  wallNow: number,
): number {
  const remaining = grantExpiresIso === undefined ? 0 : Date.parse(grantExpiresIso) - wallNow;
  return receivedAt + Math.max(0, Math.min(TTL_MS, Number.isFinite(remaining) ? remaining : 0));
}

/** The masked face shown after the box ended (no server value is kept on screen). */
export const HIDDEN_IDENTITY: Applicant360['identity'] = {
  full_name: 'hidden: the 5-minute grant ended',
  email: 'hidden',
  phone: 'hidden',
  date_of_birth: 'hidden',
};

interface Box {
  readonly deadline: number;
  readonly ended: boolean;
}

export function useRevealBox(
  data: Applicant360 | undefined,
  refetch: () => void,
): {
  readonly revealed: boolean;
  readonly left: number;
  readonly ended: boolean;
  readonly rearm: () => void;
} {
  const [box, setBox] = useState<Box | null>(null);
  const [now, setNow] = useState(() => performance.now());
  const [polls, setPolls] = useState(0);
  const unmasked = data !== undefined && !data.masked;

  // an unmasked answer opens the box once (a re-read never extends it)
  useEffect(() => {
    if (unmasked && box === null)
      setBox({ deadline: boxDeadline(performance.now(), data.grant_expires_at, Date.now()), ended: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unmasked, box === null]);

  // the countdown: once a second, and again whenever the tab comes back (a background tab's timers are throttled)
  const counting = box !== null && !box.ended;
  useEffect(() => {
    if (!counting) return undefined;
    const tick = () => setNow(performance.now());
    const t = setInterval(tick, 1000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [counting]);

  // the monotonic clock read at render too: a re-render never shows a second past the box
  const t = Math.max(now, performance.now());
  const deadline =
    box !== null ? box.deadline : unmasked ? boxDeadline(t, data.grant_expires_at, Date.now()) : t;
  const left = box?.ended === true ? 0 : Math.max(0, Math.ceil((deadline - t) / 1000));
  useEffect(() => {
    if (box !== null && !box.ended && left === 0) {
      setBox({ ...box, ended: true });
      setPolls(0);
      refetch();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [left === 0, box?.ended]);

  // the box ended but the server still answers unmasked: keep the local mask and re-read until it masks too (bounded)
  useEffect(() => {
    if (box?.ended !== true || !unmasked || polls >= REPOLL_MAX) return undefined;
    const t = setTimeout(() => {
      setPolls((n) => n + 1);
      refetch();
    }, REPOLL_MS);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [box?.ended, unmasked, polls, data]);

  return {
    revealed:
      unmasked &&
      (box === null ? boxDeadline(t, data.grant_expires_at, Date.now()) > t : !box.ended && left > 0),
    left,
    ended: box?.ended === true,
    rearm: () => setBox(null),
  };
}
