import type { BotCheck, BotProtectionPort } from '@prometheus/infra-ports';

/** Cloudflare Turnstile siteverify (prod). Fails closed on any network / provider / parse error. */
const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

export class CloudflareTurnstile implements BotProtectionPort {
  constructor(
    private readonly secret: string,
    private readonly timeoutMs = 5_000,
  ) {}

  async verify(check: BotCheck): Promise<boolean> {
    const form = new URLSearchParams({ secret: this.secret, response: check.token });
    if (check.remoteIp !== undefined) form.set('remoteip', check.remoteIp);
    try {
      const res = await fetch(SITEVERIFY_URL, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) return false;
      const body: unknown = await res.json();
      if (!isRecord(body) || body['success'] !== true) return false;
      // a token minted for another action is not valid here
      const action = body['action'];
      return action === undefined || action === check.action;
    } catch {
      return false;
    }
  }
}
