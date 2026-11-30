import type { BotCheck, BotProtectionPort } from '@prometheus/infra-ports';

/** Cloudflare Turnstile siteverify (prod). Fails closed on any network / provider / parse error. */
const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

/**
 * T3 review LOW-1: a token passes only when Cloudflare confirms it AND it was minted for this action AND on one of
 * our hostnames (a token farmed on another site key / page never passes).
 */
export class CloudflareTurnstile implements BotProtectionPort {
  private readonly hostnames: ReadonlySet<string>;

  constructor(
    private readonly secret: string,
    hostnames: readonly string[],
    private readonly timeoutMs = 5_000,
  ) {
    if (hostnames.length === 0) throw new RangeError('Turnstile needs at least one expected hostname');
    this.hostnames = new Set(hostnames.map((h) => h.toLowerCase()));
  }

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
      const action = body['action'];
      const hostname = body['hostname'];
      return (
        action === check.action && typeof hostname === 'string' && this.hostnames.has(hostname.toLowerCase())
      );
    } catch {
      return false;
    }
  }
}
