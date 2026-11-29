import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * `session_ref` voice dynamic variable (ENG-T3 §4.2, COMM-ARCH-T3-RULINGS §4): `<session_id>.<HMAC-SHA256>`
 * under a dedicated key. ElevenLabs echoes it on tool calls and the post-call webhook, which binds the vendor
 * conversation to exactly one session; it is unforgeable and carries no applicant data.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class SessionRefSigner {
  constructor(private readonly key: string) {
    if (key.length < 32) throw new RangeError('voice_session_ref_key is too short');
  }

  private mac(sessionId: string): Buffer {
    return createHmac('sha256', this.key).update(`session_ref:${sessionId}`).digest();
  }

  sign(sessionId: string): string {
    return `${sessionId}.${this.mac(sessionId).toString('base64url')}`;
  }

  /** The session id when the reference is authentic, else `undefined` (constant-time MAC comparison). */
  verify(ref: string): string | undefined {
    const dot = ref.indexOf('.');
    if (dot !== 36) return undefined;
    const sessionId = ref.slice(0, dot);
    if (!UUID.test(sessionId)) return undefined;
    const given = Buffer.from(ref.slice(dot + 1), 'base64url');
    const expected = this.mac(sessionId);
    return given.length === expected.length && timingSafeEqual(given, expected) ? sessionId : undefined;
  }
}
