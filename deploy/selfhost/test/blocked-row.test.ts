import { describe, expect, it } from 'vitest';
import { judgeBlocked } from '../proof/blocked-row.mjs';

describe('[T8-P6-7] a "blocked" row of the curator passes only when the control proves the target was reachable', () => {
  it('blocked inside and the control connects: PASS', () => {
    expect(judgeBlocked('timeout', 'connected')).toBe('PASS');
  });

  it('the control cannot reach the target either: SKIP, never PASS and never FAIL (a Linux engine’s ENOTFOUND)', () => {
    for (const [inside, control] of [
      ['ENOTFOUND', 'ENOTFOUND'],
      ['timeout', 'ECONNREFUSED'],
      ['timeout', 'ENETUNREACH'],
      ['ECONNREFUSED', 'timeout'],
    ] as const)
      expect(judgeBlocked(inside, control), `${inside}/${control}`).toBe('SKIP');
  });

  it('a connection from inside FAILS, whatever the control says; so does anything but a drop when the control connects', () => {
    expect(judgeBlocked('connected', 'connected')).toBe('FAIL');
    expect(judgeBlocked('connected', 'ENOTFOUND')).toBe('FAIL');
    expect(judgeBlocked('ENOTFOUND', 'connected')).toBe('FAIL');
  });
});
