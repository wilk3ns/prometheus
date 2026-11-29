import { describe, expect, it } from 'vitest';
import { signPostCall, verifyPostCallSignature } from '../elevenlabs/index.js';
import { SmtpMailTransport } from '../mail/index.js';
import { TURNSTILE_TEST_PASS_TOKEN, TurnstileTestFake, VoiceAgentFake } from '../local/index.js';

const SECRET = 'whsec_test_secret_value_for_unit_tests_only';
const BODY = '{"type":"post_call_transcription","data":{"conversation_id":"c1"}}';

describe('[T3-G6] ElevenLabs post-call HMAC (raw body, timestamp tolerance, constant time)', () => {
  const now = 1_800_000_000_000;
  const t = Math.floor(now / 1000);

  it('accepts the exact raw body signed with the secret', () => {
    expect(verifyPostCallSignature(SECRET, BODY, signPostCall(SECRET, BODY, t), now)).toBe(true);
  });

  it('rejects a changed body, a wrong secret, a stale or future timestamp and malformed headers', () => {
    const header = signPostCall(SECRET, BODY, t);
    expect(verifyPostCallSignature(SECRET, `${BODY} `, header, now)).toBe(false);
    expect(verifyPostCallSignature('other-secret', BODY, header, now)).toBe(false);
    expect(verifyPostCallSignature(SECRET, BODY, signPostCall(SECRET, BODY, t - 31 * 60), now)).toBe(false);
    expect(verifyPostCallSignature(SECRET, BODY, signPostCall(SECRET, BODY, t + 31 * 60), now)).toBe(false);
    for (const bad of [
      undefined,
      '',
      't=abc,v0=00',
      `t=${t}`,
      `v0=${'0'.repeat(64)}`,
      `t=${t},v0=${'z'.repeat(64)}`,
    ]) {
      expect(verifyPostCallSignature(SECRET, BODY, bad, now)).toBe(false);
    }
  });
});

describe('[T3-G3] local fakes and transport guards', () => {
  it('the Turnstile test fake passes only the documented dummy token', async () => {
    const fake = new TurnstileTestFake();
    expect(
      await fake.verify({ token: TURNSTILE_TEST_PASS_TOKEN, remoteIp: undefined, action: 'signin' }),
    ).toBe(true);
    expect(await fake.verify({ token: 'anything-else', remoteIp: undefined, action: 'signin' })).toBe(false);
  });

  it('the voice fake forgets deleted conversations and can simulate vendor failures', async () => {
    const voice = new VoiceAgentFake(SECRET);
    voice.failNextMints(1);
    await expect(
      voice.mintConversationToken({ profile: 'NO_AUDIO', maxDurationSeconds: 480, dynamicVariables: {} }),
    ).rejects.toThrow();
    expect((await voice.getConversationFacts('c1')).found).toBe(true);
    await voice.deleteConversation('c1');
    expect((await voice.getConversationFacts('c1')).found).toBe(false);
  });

  it('plaintext SMTP is refused for any non-local host', () => {
    expect(
      () =>
        new SmtpMailTransport({
          host: 'smtp.example.com',
          port: 25,
          from: 'x@y.z',
          auth: undefined,
          tls: 'NONE_LOCAL_ONLY',
        }),
    ).toThrow(RangeError);
  });
});
