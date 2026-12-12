import { describe, expect, it } from 'vitest';
import { PADES_FAULT_REASONS, classifyPadesSafely, decidePades, padesLogLine } from '../src/pades-verdict.js';
import type { PadesVerdict } from '../src/pades-runner.js';

/**
 * [T6-M-A1][architect A-5][TC-23] the sandbox's handling of a PAdES verdict: an exhaustive switch, a classifier that throws is a Track-1
 * TOOL_FAILURE (not a failed upload), and the log line is the alert source for the platform's own faults. The reason is never dropped.
 */
const JOB = '5d0d6e0e-62f4-4d9b-9c52-4a5f0f4f9a11';

describe('[A-5] decidePades / classifyPadesSafely / padesLogLine', () => {
  it('ok -> Track 2 with the path; REJECTED -> the active-content refusal; TRACK_1 -> keeps its reason', () => {
    expect(decidePades({ ok: true, path: 'B-LT' })).toEqual({ action: 'TRACK_2', path: 'B-LT' });
    expect(decidePades({ ok: false, outcome: 'REJECTED', reason: 'ACTIVE_CONTENT' })).toEqual({
      action: 'REJECT',
      code: 'SIGNED_PDF_ACTIVE_CONTENT',
    });
    expect(decidePades({ ok: false, outcome: 'TRACK_1', reason: 'RENDER_DIFFERS' })).toEqual({
      action: 'TRACK_1',
      reason: 'RENDER_DIFFERS',
    });
  });

  it('a classifier that throws (a parser on a hostile file) is TOOL_FAILURE on Track 1; CONTROL: an unsafe call propagates the throw', async () => {
    const boom = (): Promise<PadesVerdict> => Promise.reject(new SyntaxError('Unexpected token in JSON'));
    expect(decidePades(await classifyPadesSafely(boom))).toEqual({
      action: 'TRACK_1',
      reason: 'TOOL_FAILURE',
    });
    await expect(boom()).rejects.toThrow('Unexpected token');
    const fine: PadesVerdict = { ok: true, path: 'B-B' };
    expect(await classifyPadesSafely(() => Promise.resolve(fine))).toBe(fine);
  });

  it('the log line carries the reason; only the platform-fault reasons are P1 alerts; Track 2 and ordinary refusals are not', () => {
    for (const reason of PADES_FAULT_REASONS)
      expect(padesLogLine({ action: 'TRACK_1', reason }, JOB), reason).toMatchObject({
        event: 'PADES_CLASSIFIED',
        track: 1,
        reason,
        severity: 'P1',
        alert: 'PADES_PLATFORM_FAULT',
      });
    expect([...PADES_FAULT_REASONS].sort()).toEqual(['CRYPTO_ENV_FAULT', 'QPDF_WARNINGS', 'TOOL_FAILURE']);
    const ordinary = padesLogLine({ action: 'TRACK_1', reason: 'SIGNATURE_INVALID' }, JOB);
    expect(ordinary).toMatchObject({ track: 1, reason: 'SIGNATURE_INVALID' });
    expect(ordinary).not.toHaveProperty('severity');
    expect(padesLogLine({ action: 'TRACK_2', path: 'B-B' }, JOB)).toEqual({
      service: 'doc-sandbox',
      event: 'PADES_CLASSIFIED',
      jobId: JOB,
      track: 2,
      path: 'B-B',
    });
    expect(padesLogLine({ action: 'REJECT', code: 'SIGNED_PDF_ACTIVE_CONTENT' }, JOB)).toMatchObject({
      track: 1,
      outcome: 'REJECTED',
    });
  });
});
