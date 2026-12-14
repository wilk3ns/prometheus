import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  piCancelKey,
  piCreateKey,
  refundCreateKey,
  STRIPE_KEY_MAX,
} from '../../src/modules/commerce/domain/stripe-keys.js';

/**
 * [T7-M-Q][founder directive 2026-12-17] every Stripe write is idempotent. Three rules, each with a failing control:
 *  1. in the Stripe adapter every SDK write (`create`, `update`, `cancel`, `confirm`, `capture`, `del`) passes `idempotencyKey` in its request options;
 *  2. every core call of a money-moving port method names a key derived in `domain/stripe-keys.ts` (never a literal, a random id or a clock);
 *  3. the derivations are deterministic, id-only and short.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const posix = (f: string): string => relative(ROOT, f).split(sep).join('/');
const files = (dir: string, out: string[] = []): string[] => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (name === 'node_modules' || name === 'dist' || name === 'test') continue;
    if (statSync(p).isDirectory()) files(p, out);
    else if (p.endsWith('.ts') && !p.endsWith('.d.ts')) out.push(p);
  }
  return out;
};

const SDK_WRITE = /this\.stripe\.[A-Za-z]+\.(create|update|cancel|confirm|capture|del)\(/g;
/** The source text of each call from its opening parenthesis to the matching close. */
export function callBodies(text: string, opener: RegExp): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(opener)) {
    let depth = 1;
    let i = (m.index ?? 0) + m[0].length;
    const start = i;
    while (i < text.length && depth > 0) {
      const ch = text[i];
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      i += 1;
    }
    out.push(text.slice(start, i - 1));
  }
  return out;
}
export const sdkWritesWithoutKey = (text: string): number =>
  callBodies(text, SDK_WRITE).filter((b) => !/idempotencyKey/.test(b)).length;

const PORT_WRITE = /\.(createPaymentIntent|cancelPaymentIntent|createRefund)\(/g;
export const portWritesWithoutDerivedKey = (text: string): number =>
  callBodies(text, PORT_WRITE).filter((b) => !/(piCreateKey|piCancelKey|refundCreateKey)\(/.test(b)).length;

describe('[T7-M-Q][Stripe idempotency] fitness', () => {
  it('rule 1: every Stripe SDK write in the adapter carries an idempotencyKey', () => {
    const adapter = readFileSync(join(ROOT, 'packages/infra-adapters/stripe/stripe-payments.ts'), 'utf8');
    expect(callBodies(adapter, SDK_WRITE).length).toBeGreaterThanOrEqual(3); // create PI, cancel PI, create refund
    expect(sdkWritesWithoutKey(adapter)).toBe(0);
  });

  it('rule 2: every core call of a money-moving port method names a derived key', () => {
    const offenders = files(join(ROOT, 'apps/core/src'))
      .filter((f) => !posix(f).endsWith('commerce/infra/l0-guard.ts'))
      .filter((f) => portWritesWithoutDerivedKey(readFileSync(f, 'utf8')) > 0)
      .map(posix);
    expect(offenders).toEqual([]);
  });

  it('FAILING CONTROLS: an SDK write without a key, a random-nonce key and a literal key are flagged; keyed calls pass', () => {
    expect(sdkWritesWithoutKey('this.stripe.paymentIntents.create({ amount: 1 })')).toBe(1);
    expect(sdkWritesWithoutKey('this.stripe.refunds.create({ a: 1 }, { idempotencyKey: k })')).toBe(0);
    expect(portWritesWithoutDerivedKey('x.createPaymentIntent({ idempotencyKey: `pi:${ids.next()}` })')).toBe(
      1,
    );
    expect(portWritesWithoutDerivedKey("x.cancelPaymentIntent(pi, 'fixed')")).toBe(1);
    expect(portWritesWithoutDerivedKey('x.createRefund({ idempotencyKey: refundCreateKey(ob.id) })')).toBe(0);
  });

  it('rule 3: the derivations are deterministic, carry ids only and stay under the vendor limit', () => {
    const o = randomUuid();
    expect(piCreateKey(o, 'f'.repeat(64), 0)).toBe(piCreateKey(o, 'f'.repeat(64), 0));
    expect(piCreateKey(o, 'f'.repeat(64), 0)).not.toBe(piCreateKey(o, 'f'.repeat(64), 1));
    expect(piCreateKey(o, 'f'.repeat(64), 0)).not.toBe(piCreateKey(o, 'e'.repeat(64), 0));
    expect(refundCreateKey(o)).toBe(`refund:${o}:a0`);
    expect(piCancelKey('pi_123')).toBe('cancel:pi_123');
    for (const k of [piCreateKey(o, 'f'.repeat(64), 99), refundCreateKey(o), piCancelKey('pi_x')])
      expect(k.length).toBeLessThanOrEqual(STRIPE_KEY_MAX);
    expect(() => piCancelKey('x'.repeat(300))).toThrow(RangeError);
  });
});

function randomUuid(): string {
  return '11111111-2222-4333-8444-555555555555';
}
