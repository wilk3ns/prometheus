import { describe, expect, it } from 'vitest';
import { ENDED_REASONS, endedReasonOf } from '../src/modules/intake/app/ports.js';
import { mapVendorStatus } from '../src/modules/intake/app/voice-webhooks.js';

describe('[TC-22 TQ5] the vendor call status is a closed set at the webhook boundary', () => {
  it.each(ENDED_REASONS)('%s maps to itself and is not logged', (status) => {
    const events: Array<Record<string, unknown>> = [];
    expect(mapVendorStatus(status, (e) => events.push(e))).toBe(status);
    expect(events).toEqual([]);
  });

  it('an unknown conforming status becomes OTHER and is logged P3 with the raw word', () => {
    const events: Array<Record<string, unknown>> = [];
    expect(mapVendorStatus('timed-out', (e) => events.push(e))).toBe('OTHER');
    expect(events).toEqual([{ event: 'VOICE_ENDED_REASON_UNMAPPED', severity: 'P3', raw: 'timed-out' }]);
  });

  it('free text (a person name, an email, too long) never reaches the log: raw is NONCONFORMING', () => {
    const events: Array<Record<string, unknown>> = [];
    for (const raw of ['Elchin Mammadov', 'a@b.test', 'x'.repeat(33), 'Done', '']) {
      expect(mapVendorStatus(raw, (e) => events.push(e))).toBe('OTHER');
    }
    expect(events.map((e) => e['raw'])).toEqual(Array(5).fill('NONCONFORMING'));
  });

  it('CONTROL: the previous boundary (slice(0, 64) of the raw status) would have let free text through', () => {
    const raw = 'Elchin Mammadov';
    expect(raw.slice(0, 64)).toBe(raw);
    expect(endedReasonOf(raw)).toBe('OTHER');
  });
});
