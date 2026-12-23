// M-A3 journey fixtures against the REAL local core (no mock): each call walks the student's real surfaces (email OTP through Mailpit,
// the Profile Gate, a signed voice post-call, `/cart/quote`, `/orders/parent-link`) and returns the parent's capability exactly as the
// share URL carries it (`{pay origin}/p/#<token>`). Payment confirmation plays Stripe's part through core's LOCAL-ONLY stripe-fake routes
// and the signed webhook (support/smoke-kit `confirmAndDeliverIntent`, as `smoke:t4` and `e2e:seed` do); `/api/v1/dev/*` is reachable
// only on the core's loopback port, never through the edge. Talks to the core on 127.0.0.1:${CORE_HTTP_PORT:-8787} directly.
import { randomUUID } from 'node:crypto';
import { copySha256 } from '@prometheus/copy';
import {
  SEASON,
  api,
  confirmAndDeliverIntent,
  expectStatus,
  mailTo,
  TURNSTILE,
  voiceIntake,
  type Student,
} from '../../e2e/support/smoke-kit.ts';

export type PayLocale = 'az' | 'ru' | 'en';

export interface ParentLink {
  /** The 43-character capability from the share URL's fragment. */
  readonly token: string;
  readonly studentName: string;
  readonly minor: boolean;
}

const NAMES = [
  'Aysel Mammadova',
  'Murad Huseynov',
  'Leyla Aliyeva',
  'Nigar Rzayeva',
  'Elvin Guliyev',
] as const;

/**
 * Email OTP sign-in (Mailpit), as smoke-kit's `signIn`, from a fresh client IP each time: core reads `cf-connecting-ip` in this stack, and
 * one shared bucket would hit the sign-up rate limit after a dozen journeys.
 */
export async function signIn(email: string): Promise<Student> {
  const octet = (): string => String(1 + Math.floor(Math.random() * 254));
  const ip = `10.${octet()}.${octet()}.${octet()}`;
  const headers = { 'cf-connecting-ip': ip };
  expectStatus(
    await api('POST', '/api/v1/auth/email/start', {
      headers,
      body: { email, turnstile_token: TURNSTILE, preferred_language: 'en' },
    }),
    202,
    'email/start',
  );
  const mail = await mailTo(email, 'sign-in code', 10_000);
  const otp = /(\d{6})/.exec(mail.subject)?.[1];
  if (otp === undefined) throw new Error('no OTP in the sign-in mail');
  const session = expectStatus(
    await api('POST', '/api/v1/auth/email/verify', { headers, body: { email, otp } }),
    200,
    'email/verify',
  ).body;
  const token = String(session['access_token']);
  const claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as {
    sub?: string;
  };
  return { label: 'pay', email, token, applicantId: String(claims.sub ?? ''), ip };
}

/** A fresh applicant (adult or <18) with persisted matches, a two-programme quote and a parent link. */
export async function seedParentLink(opts: {
  readonly locale: PayLocale;
  readonly minor: boolean;
}): Promise<ParentLink> {
  const student = await signIn(`pay.parent.${randomUUID().slice(0, 12)}@example.test`);
  const studentName = NAMES[Math.floor(Math.random() * NAMES.length)] ?? NAMES[0];
  const profile = {
    full_name_latin: studentName,
    dob: opts.minor ? '2010-03-20' : '2000-01-01',
    citizenship_country: 'AZ',
    residence_country: 'AZ',
    // the parent page opens in the student's language (`/pay/resolve` locale_default)
    preferred_language: opts.locale,
    // the signup consents bind the text in the student's language
    consents: (['auth.signup.terms', 'auth.signup.non_eu_confirm'] as const).map((key, i) => ({
      kind: i === 0 ? 'TERMS_PRIVACY' : 'NON_EU_CONFIRM',
      copy_key: key,
      copy_sha256: copySha256(opts.locale, key),
    })),
    ...(opts.minor
      ? { minor_notice_ack: { copy_sha256: copySha256(opts.locale, 'auth.signup.minor_notice') } }
      : {}),
  };
  expectStatus(
    await api('PUT', '/api/v1/profile/completion', { token: student.token, body: profile }),
    200,
    'profile completion',
  );
  const matches = await voiceIntake(student, 'BACHELOR_ATTESTAT');
  const programs = [...new Set(matches.map((m) => String(m['program_id'])))].slice(0, 2);
  const quote = expectStatus(
    await api('POST', '/api/v1/cart/quote', {
      token: student.token,
      idem: true,
      body: { items: programs.map((program_id) => ({ program_id, admission_season: SEASON })) },
    }),
    201,
    'cart/quote',
  ).body;
  const link = expectStatus(
    await api('POST', '/api/v1/orders/parent-link', {
      token: student.token,
      idem: true,
      body: { quote_id: quote['quote_id'], locale: opts.locale, turnstile_token: TURNSTILE },
    }),
    201,
    'orders/parent-link',
  ).body;
  const token = String(link['share_url']).split('#')[1] ?? '';
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('the share URL carries no capability fragment');
  return { token, studentName, minor: opts.minor };
}

/** Stripe's part for a confirmed card: the stripe-fake intent succeeds and the signed webhook settles the order (PAID). */
export async function settlePaid(clientSecret: string): Promise<void> {
  const intent = /^(pi_fake_[0-9a-f]{24})_secret_/.exec(clientSecret)?.[1];
  if (intent === undefined) throw new Error('not a stripe-fake client secret');
  await confirmAndDeliverIntent(
    `payer.${randomUUID().slice(0, 8)}@example.test`,
    intent,
    `fp_${randomUUID().slice(0, 8)}`,
  );
}
