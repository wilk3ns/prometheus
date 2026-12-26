// T7 M-B4 journey fixture against the REAL local core (no mock): a student with PAID applications, walked through the student's real
// surfaces only — e-mail OTP (Mailpit), the Profile Gate, a signed voice post-call (matches), `/cart/quote`, a self-paid `/orders` with the
// two COPY-U1 waivers bound by hash, Stripe's part played by core's LOCAL-ONLY stripe-fake + the signed webhook — then waits until WF-02
// has compiled every application's checklist (COLLECTING_DOCS). Talks to the core on 127.0.0.1:${CORE_HTTP_PORT:-8787} directly.
import { copySha256 } from '@prometheus/copy';
import { randomUUID } from 'node:crypto';
import { SEASON, TURNSTILE, api, expectStatus, voiceIntake } from '../../e2e/support/smoke-kit.ts';
import { settlePaid, signIn } from './pay-seed.ts';

export type AppsLocale = 'az' | 'ru' | 'en';

export interface PaidStudent {
  readonly applicantId: string;
  readonly email: string;
  readonly token: string;
  readonly applications: readonly Record<string, unknown>[];
  /** The paid order (its reference and id, as `POST /orders` answered). */
  readonly order: { readonly id: string; readonly ref: string };
}

export async function seedPaidStudent(opts: {
  readonly locale: AppsLocale;
  readonly programs?: number;
  readonly minor?: boolean;
  /** How many applications must have left PAID_RESOLVING_REQ (default: all). */
  readonly resolved?: number;
}): Promise<PaidStudent> {
  const student = await signIn(`apps.${randomUUID().slice(0, 12)}@example.test`);
  const minor = opts.minor === true;
  expectStatus(
    await api('PUT', '/api/v1/profile/completion', {
      token: student.token,
      body: {
        full_name_latin: 'Aysel Mammadova',
        dob: minor ? '2010-03-20' : '2000-01-01',
        citizenship_country: 'AZ',
        residence_country: 'AZ',
        preferred_language: opts.locale,
        consents: (['auth.signup.terms', 'auth.signup.non_eu_confirm'] as const).map((key, i) => ({
          kind: i === 0 ? 'TERMS_PRIVACY' : 'NON_EU_CONFIRM',
          copy_key: key,
          copy_sha256: copySha256(opts.locale, key),
        })),
        ...(minor
          ? { minor_notice_ack: { copy_sha256: copySha256(opts.locale, 'auth.signup.minor_notice') } }
          : {}),
      },
    }),
    200,
    'profile completion',
  );
  const matches = await voiceIntake(student, 'BACHELOR_ATTESTAT');
  const programs = [...new Set(matches.map((m) => String(m['program_id'])))].slice(0, opts.programs ?? 2);
  const quote = expectStatus(
    await api('POST', '/api/v1/cart/quote', {
      token: student.token,
      idem: true,
      body: { items: programs.map((program_id) => ({ program_id, admission_season: SEASON })) },
    }),
    201,
    'cart/quote',
  ).body;
  const order = expectStatus(
    await api('POST', '/api/v1/orders', {
      token: student.token,
      idem: true,
      body: {
        quote_id: quote['quote_id'],
        turnstile_token: TURNSTILE,
        locale: opts.locale,
        attestations: (['checkout.waiver.service_scope', 'checkout.waiver.immediate_delivery'] as const).map(
          (key) => ({ copy_key: key, copy_sha256: copySha256(opts.locale, key) }),
        ),
      },
      headers: { 'x-test-ip-country': 'AZ', 'cf-connecting-ip': student.ip },
    }),
    201,
    'orders',
  ).body;
  await settlePaid(String(order['payment_intent_client_secret']));
  const deadline = Date.now() + 30_000;
  for (;;) {
    const list = expectStatus(
      await api('GET', '/api/v1/applications', { token: student.token }),
      200,
      'GET /applications',
    ).body['applications'] as Record<string, unknown>[];
    const resolved = list.filter((a) => a['status'] !== 'PAID_RESOLVING_REQ').length;
    if (list.length === programs.length && resolved >= (opts.resolved ?? programs.length))
      return {
        applicantId: student.applicantId,
        email: student.email,
        token: student.token,
        applications: list,
        order: { id: String(order['order_id']), ref: String(order['order_ref']) },
      };
    if (Date.now() > deadline)
      throw new Error(`applications still resolving: ${JSON.stringify(list.map((a) => a['status']))}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}
