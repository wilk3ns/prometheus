import type { BotCheck, BotProtectionPort } from '@prometheus/infra-ports';

/**
 * LOCAL ONLY: Turnstile test-secret fake. Mirrors Cloudflare's documented testing setup (an always-pass test secret
 * that accepts the dummy token `XXXX.DUMMY.TOKEN.XXXX`): that exact token passes, every other token fails.
 */
export const TURNSTILE_TEST_PASS_TOKEN = 'XXXX.DUMMY.TOKEN.XXXX';

export class TurnstileTestFake implements BotProtectionPort {
  readonly checks: BotCheck[] = [];

  verify(check: BotCheck): Promise<boolean> {
    this.checks.push(check);
    return Promise.resolve(check.token === TURNSTILE_TEST_PASS_TOKEN);
  }
}
