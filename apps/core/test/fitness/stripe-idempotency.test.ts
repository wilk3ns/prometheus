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

/** Where the request options sit in the SDK's argument list: `create(params, options)`, every other write `method(id, params, options)`; `rawRequest(method, path, params, options)`. */
const OPTIONS_POSITION = (method: string): number =>
  method === 'create' ? 1 : method === 'rawRequest' ? 3 : 2;

/**
 * The Stripe SDK writes of a source file, found by the TypeScript parser, so formatting, aliases and helpers cannot hide one (R1b M-30R):
 *  - a call is an SDK call when its receiver chain is rooted in `this.stripe`, a variable or parameter named `stripe` / `client`, or a LOCAL ALIAS of such a chain
 *    (`const pi = this.stripe.paymentIntents`, `const { refunds } = this.stripe`);
 *  - `rawRequest` is a write unless its first argument is the literal 'GET'; `<write>.call / .apply / .bind` is a write whose key cannot be proven;
 *  - `keyed` means the OPTIONS ARGUMENT (by position) is an object literal that sets `idempotencyKey`: the word in a params object, a comment or a spread is not a key.
 */
export function sdkWrites(text: string): Array<{ chain: string; keyed: boolean }> {
  const out: Array<{ chain: string; keyed: boolean }> = [];
  const source = ts.createSourceFile('adapter.ts', text, ts.ScriptTarget.Latest, true);
  const aliases = new Map<string, string[]>();
  const ROOTS = new Set(['stripe', 'client']);
  const unwrap = (e: ts.Expression): ts.Expression =>
    ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e)
      ? unwrap(e.expression)
      : e;
  /** The resource path below the SDK client (`[]` for the client itself), or undefined when the expression is not rooted in one. */
  const rootOf = (raw: ts.Expression): string[] | undefined => {
    const e = unwrap(raw);
    if (ts.isIdentifier(e)) return aliases.get(e.text) ?? (ROOTS.has(e.text) ? [] : undefined);
    if (ts.isPropertyAccessExpression(e)) {
      if (e.expression.kind === ts.SyntaxKind.ThisKeyword) return ROOTS.has(e.name.text) ? [] : undefined;
      const inner = rootOf(e.expression);
      return inner === undefined ? undefined : [...inner, e.name.text];
    }
    if (ts.isElementAccessExpression(e) && ts.isStringLiteralLike(e.argumentExpression)) {
      const inner = rootOf(e.expression);
      return inner === undefined ? undefined : [...inner, e.argumentExpression.text];
    }
    return undefined;
  };
  // pass 1: aliases (repeated until stable, so an alias of an alias is found)
  for (let pass = 0; pass < 3; pass += 1) {
    const collect = (n: ts.Node): void => {
      if (ts.isVariableDeclaration(n) && n.initializer !== undefined) {
        const base = rootOf(n.initializer);
        if (base !== undefined) {
          if (ts.isIdentifier(n.name)) aliases.set(n.name.text, base);
          else if (ts.isObjectBindingPattern(n.name))
            for (const el of n.name.elements)
              if (ts.isIdentifier(el.name))
                aliases.set(el.name.text, [...base, (el.propertyName ?? el.name).getText(source)]);
        }
      }
      ts.forEachChild(n, collect);
    };
    collect(source);
  }
  const keyedAt = (args: readonly ts.Expression[], position: number): boolean => {
    const options = args[position];
    if (options === undefined) return false;
    const o = unwrap(options);
    return (
      ts.isObjectLiteralExpression(o) &&
      o.properties.some(
        (p) =>
          (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) &&
          p.name.getText(source) === 'idempotencyKey',
      )
    );
  };
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const method = n.expression.name.text;
      const receiver = rootOf(n.expression.expression);
      if (receiver !== undefined && SDK_WRITE_METHODS.has(method))
        out.push({
          chain: [...receiver, method].join('.'),
          keyed: keyedAt(n.arguments, OPTIONS_POSITION(method)),
        });
      else if (receiver !== undefined && method === 'rawRequest') {
        const verb = n.arguments[0];
        const isGet = verb !== undefined && ts.isStringLiteralLike(verb) && verb.text.toUpperCase() === 'GET';
        if (!isGet) out.push({ chain: 'rawRequest', keyed: keyedAt(n.arguments, OPTIONS_POSITION(method)) });
      } else if (
        ['call', 'apply', 'bind'].includes(method) &&
        ts.isPropertyAccessExpression(n.expression.expression)
      ) {
        const inner = n.expression.expression;
        const innerReceiver = rootOf(inner.expression);
        if (innerReceiver !== undefined && SDK_WRITE_METHODS.has(inner.name.text))
          out.push({ chain: [...innerReceiver, inner.name.text].join('.'), keyed: false });
      }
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
  it('rule 1: every Stripe SDK write in the three files that may import the SDK carries an idempotencyKey in its OPTIONS argument', () => {
    const owners = [
      'packages/infra-adapters/stripe/stripe-payments.ts',
      'packages/infra-adapters/stripe/stripe-read-payments.ts',
      'packages/infra-adapters/stripe/refund-facts.ts',
    ].map((f) => readFileSync(join(ROOT, f), 'utf8'));
    expect(
      owners
        .flatMap(sdkWrites)
        .map((w) => w.chain)
        .sort(),
    ).toEqual(EXPECTED_SDK_WRITES);
    expect(owners.reduce((n, t) => n + sdkWritesWithoutKey(t), 0)).toBe(0);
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
    // M-30R blind spots: an alias, a destructured resource, a helper taking the client, rawRequest, `.call`, a key in the WRONG argument or inside params, and a spread
    expect(sdkWritesWithoutKey('const pi = this.stripe.paymentIntents; pi.create({ amount: 1 });')).toBe(1);
    expect(sdkWritesWithoutKey('const { refunds } = this.stripe; refunds.create({ a: 1 });')).toBe(1);
    expect(sdkWritesWithoutKey('function h(stripe: S) { return stripe.paymentIntents.cancel(id); }')).toBe(1);
    expect(sdkWritesWithoutKey("this.stripe.rawRequest('POST', '/v1/refunds', { a: 1 });")).toBe(1);
    expect(
      sdkWritesWithoutKey("this.stripe.rawRequest('POST', '/v1/refunds', { a: 1 }, { idempotencyKey: k });"),
    ).toBe(0);
    expect(sdkWrites("this.stripe.rawRequest('GET', '/v1/refunds')")).toEqual([]);
    expect(
      sdkWritesWithoutKey(
        'this.stripe.refunds.create.call(this.stripe.refunds, { a: 1 }, { idempotencyKey: k });',
      ),
    ).toBe(1);
    expect(sdkWritesWithoutKey('this.stripe.refunds.create({ idempotencyKey: k })')).toBe(1); // in the PARAMS position: not a key
    expect(sdkWritesWithoutKey('this.stripe.paymentIntents.cancel(id, { idempotencyKey: k })')).toBe(1); // cancel(id, params, OPTIONS): second argument is params
    expect(sdkWritesWithoutKey('this.stripe.paymentIntents.cancel(id, {}, { idempotencyKey: k })')).toBe(0);
    expect(sdkWritesWithoutKey('this.stripe.refunds.create({ a: 1 }, { ...opts })')).toBe(1);
    expect(sdkWritesWithoutKey('this.stripe.refunds.create({ a: 1 }) // idempotencyKey')).toBe(1);
    expect(sdkWritesWithoutKey('this.stripe.refunds.create({ a: 1 }, { idempotencyKey })')).toBe(0);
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
