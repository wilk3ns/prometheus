import { describe, expect, it } from 'vitest';
import {
  GRACE_MAX_PER_FAMILY_24H,
  GRACE_WINDOW_MS,
  graceVerdict,
  type GraceFacts,
} from '../src/modules/identity/domain/refresh-grace.js';

/** [T7 M-P][ADR-S-T7-24] the grace verdict, one failing control per condition. */
const OK: GraceFacts = {
  windowMs: GRACE_WINDOW_MS,
  elapsedMs: 9_000,
  headFound: true,
  headLive: true,
  clientMatchesHead: true,
  graceAlreadyUsed: false,
  gracesInFamilyLast24h: 0,
};

describe('[T7-M-P][ADR-24] graceVerdict', () => {
  it('grants the narrow case', () => {
    expect(graceVerdict(OK)).toEqual({ ok: true });
    expect(graceVerdict({ ...OK, elapsedMs: GRACE_WINDOW_MS })).toEqual({ ok: true });
    expect(graceVerdict({ ...OK, gracesInFamilyLast24h: GRACE_MAX_PER_FAMILY_24H - 1 })).toEqual({
      ok: true,
    });
  });

  it.each([
    ['older than the window', { elapsedMs: GRACE_WINDOW_MS + 1 }, 'GRACE_EXPIRED'],
    ['replacement instant never recorded (a pre-0027 row)', { elapsedMs: null }, 'GRACE_EXPIRED'],
    ['the head was rotated or revoked', { headLive: false }, 'HEAD_ROTATED'],
    ['the replacement is gone', { headFound: false }, 'NOT_PREDECESSOR'],
    ['another client', { clientMatchesHead: false }, 'CLIENT_MISMATCH'],
    ['the grace was spent', { graceAlreadyUsed: true }, 'GRACE_ALREADY_USED'],
    [
      'the family is at its 24 h cap',
      { gracesInFamilyLast24h: GRACE_MAX_PER_FAMILY_24H },
      'GRACE_FAMILY_CAP',
    ],
    ['the grace is disabled', { windowMs: 0 }, 'GRACE_DISABLED'],
  ] as const)('refuses: %s', (_name, patch, cause) => {
    expect(graceVerdict({ ...OK, ...patch })).toEqual({ ok: false, cause });
  });
});
