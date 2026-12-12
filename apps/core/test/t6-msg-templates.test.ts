import { describe, expect, it } from 'vitest';
import { LOCALES, copyText, placeholders } from '@prometheus/copy';
import { TemplateRegistry } from '../src/modules/msg/app/templates.js';
import { ReceiptGroupWatch, type ReceiptAlarm } from '../src/modules/msg/app/receipt-watch.js';
import type { StaleReceiptGroup, TemplateRenderer } from '../src/modules/msg/app/ports.js';

const renderer = (payloadKeys: TemplateRenderer['payloadKeys']): TemplateRenderer => ({
  keys: Object.keys(payloadKeys),
  p1OnBounce: [],
  payloadKeys,
  render: () => Promise.resolve({ subject: 's', html: 'h' }),
});

/** [T6-M-A1 cycle 2][reviewer L-3, architect F-2] what a template key may carry, and what an unrenderable built-in key answers. */
describe('[T6-M-A1][L-3] TemplateRegistry payload allowlist', () => {
  const registry = new TemplateRegistry([renderer({ 'receipt.a': ['x'], 'receipt.b': [] })]);

  it('a COPY-U1 key allows exactly the placeholders of its text (union over az / ru / en); a composed key its fixed variables; a renderer key what it declares', () => {
    const text = (locale: (typeof LOCALES)[number]) =>
      placeholders(copyText(locale, 'msg.portal_check_reminder'));
    expect(registry.allowedPayloadKeys('msg.portal_check_reminder')).toEqual(new Set(LOCALES.flatMap(text)));
    expect(registry.allowedPayloadKeys('notice.scenario_a')).toEqual(new Set(['university_name', 'reason']));
    expect(registry.allowedPayloadKeys('notice.scenario_a_zero_cash')).toEqual(new Set(['university_name']));
    expect(registry.allowedPayloadKeys('receipt.a')).toEqual(new Set(['x']));
    expect(registry.allowedPayloadKeys('receipt.b')).toEqual(new Set());
    // CONTROL: an unknown key allows nothing
    expect(registry.allowedPayloadKeys('receipt.unknown')).toEqual(new Set());
  });

  it('a renderer key that declares no payload keys is refused at registry construction', () => {
    expect(
      () => new TemplateRegistry([{ ...renderer({ 'receipt.a': ['x'] }), keys: ['receipt.a', 'receipt.c'] }]),
    ).toThrow(/receipt\.c declares no payload keys/);
  });

  it('a built-in key whose variables do not fit answers null (deterministic: the dispatcher marks it TEMPLATE_INVALID); the fitting payload renders (control)', () => {
    expect(registry.renderBuiltIn('msg.portal_check_reminder', 'en', { university_name: 'U' })).toBeNull();
    expect(
      registry.renderBuiltIn('msg.portal_check_reminder', 'en', {
        university_name: 'U',
        uni_portal_url: 'https://portal.example.test',
      }),
    ).not.toBeNull();
  });
});

const stale = (over: Partial<StaleReceiptGroup>): StaleReceiptGroup => ({
  groupKey: 'receipt:00000000-0000-4000-8000-000000000001',
  orderId: '00000000-0000-4000-8000-000000000001',
  ageS: 61,
  handedOver: false,
  ...over,
});

/** [T6-M-A1 cycle 2][architect F-1] the escalation rule of the receipt watch, over a fake store (the SQL is proven in t6-receipt-watch.it.ts). */
describe('[T6-M-A1][F-1] ReceiptGroupWatch escalation', () => {
  const run = async (groups: StaleReceiptGroup[]) => {
    const alarms: ReceiptAlarm[] = [];
    const asked: number[] = [];
    const result = await new ReceiptGroupWatch({
      store: {
        staleReceiptGroups: (_now, minAgeS) => (asked.push(minAgeS), Promise.resolve(groups)),
      },
      clock: { now: () => new Date('2026-12-01T10:05:00Z') },
      onAlarm: (a) => (alarms.push(a), Promise.resolve()),
    }).run();
    return { alarms, result, asked };
  };

  it.each([
    ['not handed over at 61 s', { ageS: 61, handedOver: false }, 'P1', 'RECEIPT_NOT_SENT'],
    ['handed over at 61 s', { ageS: 61, handedOver: true }, undefined, undefined],
    ['handed over at 15 min', { ageS: 900, handedOver: true }, 'P0', 'RECEIPT_UNDELIVERED'],
    [
      'not handed over at 15 min (P0 only, one alarm per group)',
      { ageS: 900, handedOver: false },
      'P0',
      'RECEIPT_UNDELIVERED',
    ],
    ['not handed over at 899 s', { ageS: 899, handedOver: false }, 'P1', 'RECEIPT_NOT_SENT'],
  ] as const)('%s', async (_label, over, level, code) => {
    const { alarms, asked } = await run([stale(over)]);
    expect(asked).toEqual([60]);
    if (level === undefined) expect(alarms).toEqual([]);
    else
      expect(alarms).toEqual([
        { level, code, groupKey: stale({}).groupKey, orderId: stale({}).orderId, ageS: over.ageS },
      ]);
  });
});
