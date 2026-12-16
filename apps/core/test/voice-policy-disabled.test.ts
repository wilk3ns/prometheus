import { VoiceVendorError, type VoiceAgentPort } from '@prometheus/infra-ports';
import { UnavailableVoiceAgent } from '@prometheus/infra-adapters/unavailable';
import { describe, expect, it } from 'vitest';
import { VoicePolicyGate } from '../src/modules/intake/index.js';

/**
 * [T8 P5c] `VOICE_POLICY_UNVERIFIED` is a P1 for a vendor whose server-side policy cannot be confirmed. With `VOICE=disabled` there is no vendor: the unavailable adapter refuses every call, and
 * paging someone at every boot and sweep for a capability that is switched off is noise that hides real P1s. Enabled voice is unchanged.
 */
const collect = (): { events: Record<string, unknown>[]; log: (event: Record<string, unknown>) => void } => {
  const events: Record<string, unknown>[] = [];
  return { events, log: (event) => events.push(event) };
};

const failing = (error: Error): VoiceAgentPort =>
  ({
    verifyServerSidePolicy: () => Promise.reject(error),
  }) as unknown as VoiceAgentPort;

const passing = (): VoiceAgentPort =>
  ({ verifyServerSidePolicy: () => Promise.resolve() }) as unknown as VoiceAgentPort;

describe('[T8-P5c][VOICE_POLICY_UNVERIFIED] no P1 while voice is disabled; unchanged when voice is enabled', () => {
  it('voice disabled: voice stays unavailable at boot and on every sweep, and nothing is raised', async () => {
    const { events, log } = collect();
    const gate = new VoicePolicyGate(new UnavailableVoiceAgent(), log);
    expect(await gate.verify()).toBe(false);
    expect(await gate.verify()).toBe(false);
    expect(gate.isAvailable()).toBe(false);
    expect(events).toEqual([]);
  });

  it("control: voice enabled but the vendor cannot confirm the policy -> the P1 is raised, with the vendor's own reason", async () => {
    const { events, log } = collect();
    const gate = new VoicePolicyGate(
      failing(new VoiceVendorError('NO_AUDIO FREE: the duration cap is 600 s')),
      log,
    );
    expect(await gate.verify()).toBe(false);
    expect(events).toEqual([
      {
        event: 'VOICE_POLICY_UNVERIFIED',
        severity: 'P1',
        reason: 'NO_AUDIO FREE: the duration cap is 600 s',
      },
    ]);
  });

  it('control: voice enabled and the vendor call fails in an unexpected way -> still a P1', async () => {
    const { events, log } = collect();
    expect(await new VoicePolicyGate(failing(new Error('socket hang up')), log).verify()).toBe(false);
    expect(events).toEqual([
      { event: 'VOICE_POLICY_UNVERIFIED', severity: 'P1', reason: 'unexpected error' },
    ]);
  });

  it('control: voice enabled and verified -> available, nothing raised', async () => {
    const { events, log } = collect();
    const gate = new VoicePolicyGate(passing(), log);
    expect(await gate.verify()).toBe(true);
    expect(gate.isAvailable()).toBe(true);
    expect(events).toEqual([]);
  });
});
