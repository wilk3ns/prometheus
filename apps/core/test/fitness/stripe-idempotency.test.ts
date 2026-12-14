import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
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

const SDK_WRITE_METHODS: ReadonlySet<string> = new Set([
  'create',
  'update',
  'cancel',
  'confirm',
  'capture',
  'del',
  'expire',
  'attach',
  'detach',
]);
/** Every write the Stripe adapter makes, by resource chain: adding a fourth is a deliberate edit of this list. */
export const EXPECTED_SDK_WRITES: readonly string[] = [
  'paymentIntents.cancel',
  'paymentIntents.create',
  'refunds.create',
];

/** `this.stripe.<resource>[.<sub>].<method>(...)` calls found by the TypeScript parser: whitespace, line breaks and any resource depth cannot hide one. */
export function sdkWrites(text: string): Array<{ chain: string; keyed: boolean }> {
  const out: Array<{ chain: string; keyed: boolean }> = [];
  const source = ts.createSourceFile('adapter.ts', text, ts.ScriptTarget.Latest, true);
  const chainOf = (e: ts.Expression): string[] | undefined => {
    if (ts.isPropertyAccessExpression(e)) {
      const inner = chainOf(e.expression);
      return inner === undefined ? undefined : [...inner, e.name.text];
    }
    return e.kind === ts.SyntaxKind.ThisKeyword ? [] : undefined;
  };
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const chain = chainOf(n.expression);
      const method = n.expression.name.text;
      if (chain !== undefined && chain[0] === 'stripe' && SDK_WRITE_METHODS.has(method))
        out.push({ chain: chain.slice(1).join('.'), keyed: /\bidempotencyKey\b/.test(n.getText(source)) });
    }
    ts.forEachChild(n, visit);
  };
  visit(source);
  return out;
}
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
export const sdkWritesWithoutKey = (text: string): number => sdkWrites(text).filter((w) => !w.keyed).length;

const PORT_WRITE = /\.(createPaymentIntent|cancelPaymentIntent|createRefund)\(/g;
export const portWritesWithoutDerivedKey = (text: string): number =>
  callBodies(text, PORT_WRITE).filter((b) => !/(piCreateKey|piCancelKey|refundCreateKey)\(/.test(b)).length;

describe('[T7-M-Q][Stripe idempotency] fitness', () => {
  it('rule 1: every Stripe SDK write in the adapter carries an idempotencyKey', () => {
    const adapter = readFileSync(join(ROOT, 'packages/infra-adapters/stripe/stripe-payments.ts'), 'utf8');
    expect(
      sdkWrites(adapter)
        .map((w) => w.chain)
        .sort(),
    ).toEqual(EXPECTED_SDK_WRITES);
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
    // formatting cannot hide a write: a multi-line chain, a two-level resource and a method chained after the call
    expect(sdkWritesWithoutKey('this.stripe.paymentIntents\n  .create({ amount: 1 })\n  .catch(f)')).toBe(1);
    expect(sdkWritesWithoutKey('this.stripe.checkout.sessions.create({ a: 1 })')).toBe(1);
    expect(
      sdkWritesWithoutKey('this.stripe.checkout.sessions\n.create({ a: 1 }, { idempotencyKey: k })'),
    ).toBe(0);
    expect(sdkWrites('this.stripe.paymentIntents.retrieve(id)')).toEqual([]);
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
