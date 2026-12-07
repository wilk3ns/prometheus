import { describe, expectTypeOf, it } from 'vitest';
import type {
  AssertDurable,
  Durable,
  DurableIo,
  DurableKey,
  IsLiteral,
  Uuid,
  WikiNodeRef,
} from '../../src/durable/durable-types.js';

/** [T6-G3][TC-18a R-B] the compile-time half of the DBOS PII fitness: typecheck is the test, `@ts-expect-error` lines are the failing controls. */
describe('Durable<T> (TC-18a R-B)', () => {
  it('string literal and literal unions: OK', () => {
    expectTypeOf<IsLiteral<'A'>>().toEqualTypeOf<true>();
    expectTypeOf<Durable<'A'>>().toEqualTypeOf<'A'>();
    expectTypeOf<Durable<'A' | 'B'>>().toEqualTypeOf<'A' | 'B'>();
  });
  it('plain string: never', () => {
    expectTypeOf<IsLiteral<string>>().toEqualTypeOf<false>();
    expectTypeOf<Durable<string>>().toBeNever();
    expectTypeOf<AssertDurable<{ email: string }>>().not.toEqualTypeOf<[]>();
  });
  it('template literals: never', () => {
    expectTypeOf<Durable<`wf:${string}`>>().toBeNever();
    expectTypeOf<Durable<`${number}`>>().toBeNever();
    expectTypeOf<Durable<Uppercase<string>>>().toBeNever();
    expectTypeOf<AssertDurable<'A' | `x${string}`>>().not.toEqualTypeOf<[]>();
    expectTypeOf<AssertDurable<{ [k: `n:${string}`]: 1 }>>().not.toEqualTypeOf<[]>();
  });
  it('void / undefined / null / number / boolean: OK', () => {
    expectTypeOf<Durable<void>>().toEqualTypeOf<void>();
    expectTypeOf<AssertDurable<void>>().toEqualTypeOf<[]>();
    expectTypeOf<AssertDurable<{ a: number; b: boolean; c: null; d?: undefined }>>().toEqualTypeOf<[]>();
  });
  it('brands: OK; forged brand and bigint: never', () => {
    expectTypeOf<Durable<Uuid>>().toEqualTypeOf<Uuid>();
    expectTypeOf<Durable<WikiNodeRef>>().toEqualTypeOf<WikiNodeRef>();
    expectTypeOf<
      AssertDurable<{ readonly refs: readonly { nodeId: WikiNodeRef; key: DurableKey; version: number }[] }>
    >().toEqualTypeOf<[]>();
    expectTypeOf<Durable<string & { readonly __brand: 'Uuid' }>>().toBeNever();
    expectTypeOf<Durable<bigint>>().toBeNever();
  });
  it('Date and other non-plain shapes: never', () => {
    expectTypeOf<Durable<Date>>().toBeNever();
    expectTypeOf<AssertDurable<{ at: Date }>>().not.toEqualTypeOf<[]>();
    expectTypeOf<Durable<Record<string, 1>>>().toBeNever();
    expectTypeOf<Durable<object>>().toBeNever();
    expectTypeOf<Durable<unknown>>().toBeNever();
    expectTypeOf<Durable<any>>().toBeNever();
  });
});

// compile-only call-site controls (never executed)
export function _durableCallSites(io: DurableIo): void {
  void io.step('ok-literal', async () => 'COMPILED' as const);
  void io.step('ok-void', async () => {});
  // @ts-expect-error plain string return
  void io.step('bad-string', async () => 'x' as string);
  // @ts-expect-error Date return
  void io.step('bad-date', async () => new Date());
  // @ts-expect-error template-literal return
  void io.step('bad-template', async () => `k:${Math.random()}` as `k:${number}`);
}
