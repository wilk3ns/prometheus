import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { VendorCallUnderL0Error, isL0Held, runTx } from '@prometheus/db';
import type { PaymentPort } from '@prometheus/infra-ports';
import { guardInviteMailAgainstL0, guardPaymentsAgainstL0 } from '../src/modules/commerce/index.js';
import { openHarness, type Harness } from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

const read = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

/**
 * [T4-G2][consult 9.5] No vendor port is called while L0 is held: (a) every PaymentPort / mail method of the guard
 * decorators throws `VendorCallUnderL0Error` inside `runTx('COMMERCE')` (with an unguarded control that does not),
 * (b) the composition roots wrap the raw adapters and never hand them out unwrapped (static), (c) a full settlement
 * flow through the composed runtime never reaches the vendor with L0 held.
 */
describe('[T4-G2][9.5] L0 no-vendor-call', () => {
  let h: Harness;
  let cat: Catalog;
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    await h?.close();
  });
  const c = commerceIt(() => h);

  it('every guarded PaymentPort method (and mail.send) throws VendorCallUnderL0Error inside runTx(COMMERCE); the unguarded control does not', async () => {
    const raw = h.runtime.adapters.stripeFake;
    const inner = vi.spyOn(raw, 'retrievePaymentFacts');
    const guarded = guardPaymentsAgainstL0(raw);
    const methods = Object.keys(guarded).filter((k) => k !== 'verifyStripeWebhook') as Array<
      keyof PaymentPort
    >;
    expect(methods.sort()).toEqual(
      [
        'cancelPaymentIntent',
        'createPaymentIntent',
        'createRefund',
        'listDisputes',
        'listIntentsForOrder',
        'listRefunds',
        'retrieveClientSecret',
        'retrievePaymentFacts',
        'retrieveRefund',
      ].sort(),
    );
    for (const m of methods) {
      await expect(
        runTx(h.runtime.db, 'COMMERCE', async () => {
          await (guarded[m] as (...a: unknown[]) => Promise<unknown>)('pi_x', 'k');
        }),
        m,
      ).rejects.toBeInstanceOf(VendorCallUnderL0Error);
    }
    const sendSpy = vi.spyOn(h.runtime.adapters.mail, 'send');
    const mail = guardInviteMailAgainstL0({
      send: async (m) => {
        await h.runtime.adapters.mail.send(m);
      },
    });
    await expect(
      runTx(h.runtime.db, 'COMMERCE', async () => {
        await mail.send({
          to: 'a@example.test',
          subject: 's',
          html: 'h',
          language: 'en',
          idempotencyKey: 'k',
        });
      }),
    ).rejects.toBeInstanceOf(VendorCallUnderL0Error);
    expect(sendSpy).not.toHaveBeenCalled();
    sendSpy.mockRestore();
    // control: the same call on the UNGUARDED fake reaches the vendor under L0 (so the decorator is what protects us)
    let heldAtCall: boolean | undefined;
    inner.mockImplementation(() => {
      heldAtCall = isL0Held();
      return Promise.reject(new Error('stop'));
    });
    await runTx(h.runtime.db, 'COMMERCE', async () => {
      await raw.retrievePaymentFacts('pi_x').catch(() => undefined);
    });
    expect(heldAtCall).toBe(true);
    inner.mockRestore();
  });

  it('static: the composition roots wrap adapters.payments / adapters.mail and use no raw reference elsewhere', () => {
    for (const file of ['../src/composition/commerce.ts', '../src/composition/ops.ts']) {
      const src = read(file).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
      const raw = [...src.matchAll(/\badapters\.(payments|mail|stripeFake)\b/g)].map((m) => m.index ?? 0);
      for (const at of raw) {
        const before = src.slice(Math.max(0, at - 48), at);
        expect(before, `${file}: raw adapter reference at ${at}`).toMatch(
          /guard(Payments|InviteMail)AgainstL0\((inviteMailOver\()?$/,
        );
      }
    }
    const commerce = read('../src/composition/commerce.ts');
    expect(commerce).toContain('guardPaymentsAgainstL0(adapters.payments)');
    expect(commerce).toContain('guardInviteMailAgainstL0(inviteMailOver(adapters.mail))');
  });

  it('a full flow (pay, tampered pay -> refund -> failed-refund mail, receipt mail) reaches the vendor only with L0 released', async () => {
    const raw = h.runtime.adapters.stripeFake;
    const seen: Array<{ call: string; held: boolean }> = [];
    const spies = (
      [
        'createPaymentIntent',
        'retrievePaymentFacts',
        'createRefund',
        'listRefunds',
        'retrieveRefund',
      ] as const
    ).map((name) => {
      const original = raw[name].bind(raw) as (...a: unknown[]) => unknown;
      return vi.spyOn(raw, name).mockImplementation(((...a: unknown[]) => {
        seen.push({ call: name, held: isL0Held() });
        return original(...a);
      }) as never);
    });
    const mailSpy = vi.spyOn(h.runtime.adapters.mail, 'send');
    try {
      const ok = await c.buyer('l0-ok');
      const o1 = await c.placeOrder(ok, [cat.t2, cat.t3]);
      expect(await c.payStatus(o1.intentId)).toBe('PAID');
      const bad = await c.buyer('l0-bad');
      const o2 = await c.placeOrder(bad, [cat.t2, cat.t3]);
      c.fake().tamper(o2.intentId, { amountCents: 100n, pricedSha256: '0'.repeat(64) });
      await c.pay(o2.intentId);
      await c.approveRefunds(); // FO-T6-1: the refund reaches the vendor only after staff approval
      await c.settle();
      await c.flushMail();
    } finally {
      for (const s of spies) s.mockRestore();
    }
    const calls = new Set(seen.map((x) => x.call));
    for (const name of ['createPaymentIntent', 'retrievePaymentFacts', 'createRefund'])
      expect(calls, name).toContain(name);
    expect(mailSpy).toHaveBeenCalled();
    expect(seen.filter((x) => x.held)).toEqual([]);
    mailSpy.mockRestore();
  });
});
