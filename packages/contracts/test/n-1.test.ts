import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { CreateOrderResponse, PayStatusResponse, PaymentSessionResponse } from '../src/index.js';

/** [ADR-S-T8-14 versioning] the N-1 server's bodies must stay readable by this release's client, and unknown additions must be ignored. */
const DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'n-1');
const fixture = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(DIR, name), 'utf8')) as Record<string, unknown>;

const CASES = [
  ['create-order.json', CreateOrderResponse],
  ['payment-session.json', PaymentSessionResponse],
  ['pay-status.json', PayStatusResponse],
] as const;

describe('N-1 response fixtures against the current client view of each schema', () => {
  it.each(CASES)('%s parses, also with an unknown key added by a newer server', (name, schema) => {
    const body = fixture(name);
    expect(schema.loose().safeParse(body).success).toBe(true);
    expect(schema.loose().safeParse({ ...body, added_in_n_plus_1: 'x' }).success).toBe(true);
  });

  it.each(CASES)(
    '%s is also exactly what the strict server schema accepts (the fixture is a real N-1 body)',
    (name, schema) => {
      expect(schema.safeParse(fixture(name)).success).toBe(true);
    },
  );

  it.each(CASES)('FAILING CONTROL %s: a field made required since N-1 is caught', (name, schema) => {
    const grown = schema.loose().and(z.object({ added_required_since_n_minus_1: z.string() }));
    expect(grown.safeParse(fixture(name)).success).toBe(false);
  });

  it('FAILING CONTROL: a removed field is caught (strict server schema over a body that lost a member)', () => {
    const body = fixture('create-order.json');
    delete body['intent_state'];
    expect(CreateOrderResponse.loose().safeParse(body).success).toBe(false);
  });
});
