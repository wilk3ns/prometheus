import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import type { EdgeContextPort } from '@prometheus/infra-ports';
import type { AppEnv, RouteSpec } from '../src/http/context.js';
import { commerceRoutes } from '../src/modules/commerce/http/routes.js';
import { intakeRoutes } from '../src/modules/intake/http/routes.js';
import { emailRoutes } from '../src/modules/msg/http/routes.js';
import { telegramRoutes } from '../src/modules/msg/http/telegram-routes.js';

/**
 * [ENG-T8 P6-0 C3][ruling 2: webhooks are exempt from the address rule because "no webhook handler reads the client address"] That sentence is a claim about code, so it is pinned: each vendor
 * webhook handler is run with a context that records every `c.get(...)` and a service that records every argument, with an address on the request: the address is read nowhere and reaches
 * no service. The sources of the handlers and of the four services behind them name no address either. A handler that starts to read it fails here, and the exemption must then be reconsidered.
 */
const SRC = join(import.meta.dirname, '..', 'src');
const SENTINEL = '203.0.113.77';

interface Call {
  readonly service: string;
  readonly method: string;
  readonly args: readonly unknown[];
}

/** A service whose every method records its call and answers like a handled webhook. */
function spy(service: string, calls: Call[]): never {
  return new Proxy(
    {},
    {
      get:
        (_target, method) =>
        (...args: unknown[]) => {
          calls.push({ service, method: String(method), args });
          return Promise.resolve({ ok: true });
        },
    },
  ) as never;
}

function webhookSpecs(calls: Call[]): RouteSpec[] {
  const poisoned: EdgeContextPort = {
    facts: () => {
      throw new Error('a webhook read the edge facts');
    },
  } as never;
  return [
    ...commerceRoutes({
      checkout: spy('checkout', calls),
      publicQuote: spy('publicQuote', calls),
      pay: spy('pay', calls),
      post: spy('post', calls),
      webhooks: spy('stripe', calls),
      edge: poisoned,
      throttle: spy('throttle', calls),
    }),
    ...intakeRoutes(spy('intake', calls), spy('voice', calls)),
    ...emailRoutes(spy('email', calls)),
    ...telegramRoutes({ bot: spy('telegram', calls), uploadLinks: spy('links', calls), webhookSecret: 'x' }),
  ].filter((spec) => spec.audience === 'webhook');
}

describe('[ENG-T8 P6-0 C3] no webhook handler reads the client address', () => {
  it('the five vendor webhooks are exactly the routes the address rule exempts', () => {
    expect(
      webhookSpecs([])
        .map((s) => s.path)
        .sort(),
    ).toEqual([
      '/api/v1/webhooks/elevenlabs/post-call',
      '/api/v1/webhooks/elevenlabs/tools/:tool',
      '/api/v1/webhooks/email/events',
      '/api/v1/webhooks/stripe',
      '/api/v1/webhooks/telegram',
    ]);
  });

  it('run with an address on the request: no c.get / c.var read, and no service ever receives it', async () => {
    const calls: Call[] = [];
    const reads: string[] = [];
    const app = new Hono<AppEnv>();
    app.use(async (c, next) => {
      c.set('clientIp', SENTINEL);
      const get = c.get.bind(c) as (key: string) => unknown;
      Object.defineProperty(c, 'get', {
        value: (key: string) => {
          reads.push(key);
          return get(key);
        },
      });
      Object.defineProperty(c, 'var', {
        get: () => {
          reads.push('var');
          return {};
        },
      });
      await next();
    });
    for (const spec of webhookSpecs(calls)) app.on([spec.method], [spec.path], (c) => spec.handler(c));
    const bodies: Record<string, string> = {
      '/api/v1/webhooks/elevenlabs/tools/x': '{}',
      '/api/v1/webhooks/elevenlabs/post-call': '{}',
      '/api/v1/webhooks/email/events': '{}',
      '/api/v1/webhooks/stripe': '{}',
      '/api/v1/webhooks/telegram': '{}',
    };
    for (const [path, body] of Object.entries(bodies)) {
      await app.request(path, {
        method: 'POST',
        body,
        headers: {
          'x-prom-client-ip': SENTINEL,
          'cf-connecting-ip': SENTINEL,
          'stripe-signature': 't=1,v1=x',
          'svix-id': 'a',
          'svix-timestamp': '1',
          'svix-signature': 'v1,x',
          'x-telegram-bot-api-secret-token': 'x',
        },
      });
    }
    expect(new Set(calls.map((call) => call.service))).toEqual(
      new Set(['stripe', 'voice', 'email', 'telegram']),
    );
    expect(reads).toEqual([]);
    expect(JSON.stringify(calls)).not.toContain(SENTINEL);
  });

  it('the source of every webhook handler and of the four services behind them names no address and no edge fact', () => {
    for (const spec of webhookSpecs([])) {
      const text = String(spec.handler);
      expect(text, spec.path).not.toMatch(/clientIp|edge|facts\(|\.get\(|\.var\b/);
    }
    for (const file of [
      'modules/commerce/settlement/webhooks.ts',
      'modules/intake/app/voice-webhooks.ts',
      'modules/msg/app/webhook-service.ts',
      'modules/msg/app/telegram-service.ts',
      'http/body.ts',
    ])
      expect(readFileSync(join(SRC, file), 'utf8'), file).not.toMatch(/clientIp|EdgeContext|edge\.facts/);
  });
});
