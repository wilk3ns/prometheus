import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Database } from '@prometheus/db';
import { ApiError, ApplicantMatchInput } from '@prometheus/contracts';
import { signedMailEvent, type StripeFake, type TelegramFake } from '@prometheus/infra-adapters/local';
import type { MatchService } from '../modules/matching/index.js';
import { WebhookSignatureError, type EmailWebhooks } from '../modules/msg/index.js';
import { readBody, readQuery } from '../http/body.js';
import type { AppContext, RouteSpec } from '../http/context.js';

/**
 * LOCAL ONLY (registered by the app only when `devEndpoints`, i.e. INFRA_PROFILE=local): lets an out-of-process
 * client (`pnpm smoke:t4`) act as the payer's browser + Stripe towards the in-process `stripe-fake`:
 *   POST /api/v1/dev/stripe/payment-intents/:id/confirm  -> the payer confirms through Elements
 *   POST /api/v1/dev/stripe/payment-intents/:id/event    -> a webhook event exactly as Stripe would sign it
 * The event is returned (raw body + `Stripe-Signature`) and must be POSTed to /api/v1/webhooks/stripe like Stripe
 * does: nothing here bypasses the signature check or the workflows.
 */
const Confirm = z.strictObject({
  outcome: z.enum(['succeeded', 'processing', 'requires_action', 'declined']),
  card_country: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .optional(),
  card_fingerprint: z
    .string()
    .regex(/^[A-Za-z0-9_]{1,64}$/)
    .optional(),
  payer_email: z.email().max(254).optional(),
});
const Event = z.strictObject({
  type: z.enum(['payment_intent.succeeded', 'payment_intent.canceled', 'payment_intent.payment_failed']),
});

function intentId(c: AppContext): string {
  const id = c.req.param('id');
  if (id === undefined || !/^pi_fake_[0-9a-f]{24}$/.test(id)) throw new ApiError('NOT_FOUND');
  return id;
}

/** What the clock routes need of the runtime (structural, so this file never imports the bootstrap). */
export interface DevClockRuntime {
  readonly commerce: {
    readonly dueTimers: {
      runDueTimersNow(asOfUtc: Date): Promise<{ claimed: number; fired: number; failed: number }>;
    };
    readonly driver: { drainOnce(): Promise<number> };
  };
  sweep(): Promise<object>;
}

const TimeTravel = z.strictObject({
  hours: z
    .number()
    .min(0)
    .max(24 * 400),
});

/**
 * LOCAL ONLY (same registration gate as above): lets `pnpm smoke:t5` stand in for the passage of time and for the 60 s sweep without
 * waiting for them. `time-travel` fires the data-driven timers (`apps.due_timer`) that would be due `hours` from now, exactly as
 * `runDueTimersNow` does in the time-travel ITs, then drains the settlement outbox; `sweep` runs one WF-21 pass. Neither skips a
 * check: timers and sweeps run their ordinary handlers.
 */
export function clockDevRoutes(runtime: DevClockRuntime): RouteSpec[] {
  return [
    {
      method: 'POST',
      path: '/api/v1/dev/time-travel',
      audience: 'public',
      handler: async (c) => {
        const body = await readBody(c, TimeTravel);
        const timers = await runtime.commerce.dueTimers.runDueTimersNow(
          new Date(Date.now() + body.hours * 3_600_000),
        );
        const drained = await runtime.commerce.driver.drainOnce();
        return c.json({ timers, drained });
      },
    },
    {
      method: 'POST',
      path: '/api/v1/dev/sweep',
      audience: 'public',
      handler: async (c) => c.json({ report: await runtime.sweep() }),
    },
  ];
}

/**
 * LOCAL ONLY (same registration gate): the quote lives 15 minutes (`QUOTE_TTL_MS`, a constant of the pricing rules), which a browser journey cannot wait for and time-travel does not
 * reach (it fires timers). `POST /api/v1/dev/quotes/:id/expire` moves ONE quote's `expires_at` into the past; the ordinary checkout then refuses it with `QUOTE_EXPIRED` through the
 * real clock comparison (nothing is skipped, no TTL is configurable, no clock is faked). The route lives in this file, which only `server.ts` imports (fitness: `t7-mr-quote-expiry.it.ts`),
 * so the production composition does not contain it.
 */
export function quoteDevRoutes(db: Database): RouteSpec[] {
  return [
    {
      method: 'POST',
      path: '/api/v1/dev/quotes/:id/expire',
      audience: 'public',
      handler: async (c) => {
        const id = c.req.param('id');
        if (id === undefined || !z.uuid().safeParse(id).success) throw new ApiError('NOT_FOUND');
        const res = await db
          .updateTable('commerce.quote')
          .set({ expires_at: new Date(Date.now() - 1000) })
          .where('id', '=', id)
          .executeTakeFirst();
        if (res.numUpdatedRows === 0n) throw new ApiError('NOT_FOUND');
        return c.json({ expired: true });
      },
    },
  ];
}

/** The lines a local journey can have seeded, by route segment: a HEALTH_ART9 slot (pre-arrival) and a TEXT slot (the essay review), both of the requirement registry. */
const SEEDED_LINES = { 'health-line': 'MEDICAL_CERTIFICATE', 'essay-line': 'MOTIVATION_LETTER' } as const;

const FailNextCreates = z.strictObject({
  count: z.number().int().min(1).max(10),
  /** `unknown`: the vendor never answers usefully (5xx / timeout): the order stays open CONFIRMING. `refused`: a definite 4xx: the order closes. */
  kind: z.enum(['unknown', 'refused']),
});

/**
 * LOCAL ONLY (same registration gate; wired by `server.ts`, never imported by the production composition): scripts the stripe-fake's NEXT PaymentIntent creates from an out-of-process
 * journey (`POST /api/v1/dev/stripe/fail-next-creates {count, kind}`), so a browser can walk the unknown-outcome ("being confirmed") and the definite-refusal paths. Nothing is
 * skipped: the order service, the minter and the confirmation sweep run exactly as in production, only the vendor's answer is scripted.
 */
export function stripeFaultDevRoutes(fake: StripeFake): RouteSpec[] {
  return [
    {
      method: 'POST',
      path: '/api/v1/dev/stripe/fail-next-creates',
      audience: 'public',
      handler: async (c) => {
        const body = await readBody(c, FailNextCreates);
        if (body.kind === 'unknown') fake.failNextCreates(body.count);
        else fake.refuseNextCreates(body.count);
        return c.json({ scripted: body.count, kind: body.kind });
      },
    },
  ];
}

/**
 * LOCAL ONLY (same registration gate): no golden fixture has a PRE-ARRIVAL health line (WUT's `OCCUPATIONAL_MEDICAL_EXAM` is presented on arrival, so it is IN_PERSON and takes no upload), so
 * the GDPR Art. 9 consent upload could not be walked in a browser. `POST /api/v1/dev/applications/:id/health-line` adds a `MEDICAL_CERTIFICATE` line (a HEALTH_ART9 slot of the requirement
 * registry, phase SUBMISSION, mandatory) and `.../essay-line` a `MOTIVATION_LETTER` line (a TEXT slot: the VALIDATED verdict and the essay review; only one golden programme has one, and a master persona buys no 2-programme cart there) to ONE application of a local database, through the ordinary tables the blueprint writes: the upload gate, the consent binding and the
 * health handling then run unchanged. It is idempotent (a second call returns the same line) and touches no vault fixture.
 */
export function requirementLineDevRoutes(db: Database): RouteSpec[] {
  return Object.entries(SEEDED_LINES).map(([segment, code]) => ({
    method: 'POST',
    path: `/api/v1/dev/applications/:id/${segment}`,
    audience: 'public',
    handler: async (c) => {
      const id = c.req.param('id');
      if (id === undefined || !z.uuid().safeParse(id).success) throw new ApiError('NOT_FOUND');
      // two idempotent upserts, no transaction: a crash between them leaves an empty slot group, which the retry fills (the dev seed is idempotent)
      const line = await (async () => {
        const app = await db
          .selectFrom('apps.application')
          .select(['applicant_id'])
          .where('id', '=', id)
          .executeTakeFirst();
        if (app === undefined) throw new ApiError('NOT_FOUND');
        const group = await db
          .insertInto('apps.slot_group')
          .values({ id: randomUUID(), applicant_id: app.applicant_id, requirement_code: code })
          .onConflict((oc) =>
            oc.columns(['applicant_id', 'requirement_code']).doUpdateSet({ updated_at: new Date() }),
          )
          .returning(['id'])
          .executeTakeFirstOrThrow();
        const item = await db
          .insertInto('apps.checklist_item')
          .values({
            id: randomUUID(),
            application_id: id,
            slot_group_id: group.id,
            requirement_code: code,
            is_mandatory: true,
            phase: 'SUBMISSION',
          })
          .onConflict((oc) =>
            oc.columns(['application_id', 'requirement_code']).doUpdateSet({ updated_at: new Date() }),
          )
          .returning(['id', 'requirement_code', 'phase', 'status'])
          .executeTakeFirstOrThrow();
        return { ...item, slot_group_id: group.id };
      })();
      return c.json({
        checklist_item_id: line.id,
        slot_group_id: line.slot_group_id,
        requirement_code: line.requirement_code,
        phase: line.phase,
        status: line.status,
      });
    },
  }));
}

export function stripeFakeDevRoutes(fake: StripeFake): RouteSpec[] {
  return [
    {
      method: 'POST',
      path: '/api/v1/dev/stripe/payment-intents/:id/confirm',
      audience: 'public',
      handler: async (c) => {
        const body = await readBody(c, Confirm);
        const status = fake.confirm(intentId(c), {
          outcome: body.outcome,
          ...(body.card_country === undefined ? {} : { cardCountry: body.card_country }),
          ...(body.card_fingerprint === undefined ? {} : { cardFingerprint: body.card_fingerprint }),
          ...(body.payer_email === undefined ? {} : { payerEmail: body.payer_email }),
        });
        return c.json({ status });
      },
    },
    {
      method: 'POST',
      path: '/api/v1/dev/stripe/payment-intents/:id/event',
      audience: 'public',
      handler: async (c) => {
        const body = await readBody(c, Event);
        const signed = fake.signedEvent(body.type, intentId(c));
        return c.json({ raw_body: signed.rawBody, signature: signed.signature });
      },
    },
  ];
}

const MailEmit = z.strictObject({
  type: z.enum([
    'email.delivered',
    'email.bounced',
    'email.complained',
    'email.delivery_delayed',
    'email.sent',
  ]),
  provider_message_id: z.string().min(1).max(128),
  to: z.email().max(254),
  bounce: z.enum(['Permanent', 'Transient']).optional(),
});

/**
 * LOCAL ONLY: `POST /api/v1/dev/mail/emit-event` makes the local provider emit a delivery event for a message, signed with the local webhook
 * secret and delivered through the REAL webhook handler (signature, dedupe and state machine all run). Absent from the production
 * composition (this file is reachable only from `server.ts`; the prod image check forbids `/api/v1/dev/*`).
 */
export function mailDevRoutes(webhooks: EmailWebhooks, secret: string): RouteSpec[] {
  return [
    {
      method: 'POST',
      path: '/api/v1/dev/mail/emit-event',
      audience: 'public',
      handler: async (c) => {
        const b = await readBody(c, MailEmit);
        const event = signedMailEvent(
          secret,
          b.type,
          b.provider_message_id,
          b.to,
          b.bounce === undefined ? undefined : { type: b.bounce, subType: 'General' },
        );
        try {
          return c.json({
            outcome: await webhooks.handle(event.body, {
              id: event.headers['svix-id'],
              timestamp: event.headers['svix-timestamp'],
              signature: event.headers['svix-signature'],
            }),
          });
        } catch (error) {
          if (error instanceof WebhookSignatureError) throw new ApiError('WEBHOOK_SIGNATURE_INVALID');
          throw error;
        }
      },
    },
  ];
}

const TelegramSentQuery = z.strictObject({ bot: z.enum(['student', 'ops']).default('student') });

/**
 * LOCAL ONLY: `GET /api/v1/dev/telegram/sent[?bot=ops]` lists what the recording Telegram fakes were asked to do (messages with their
 * inline keyboards, best-effort deletions, callback answers). The student bot is the default; `bot=ops` reads the separate ops alert bot.
 * Absent from the production composition (reachable only from `server.ts`; the prod image check forbids `/api/v1/dev/*`).
 */
export function telegramDevRoutes(student: TelegramFake, ops: TelegramFake): RouteSpec[] {
  return [
    {
      method: 'GET',
      path: '/api/v1/dev/telegram/sent',
      audience: 'public',
      handler: (c) => {
        const query = readQuery(c, TelegramSentQuery);
        return Promise.resolve(c.json((query.bot === 'ops' ? ops : student).log()));
      },
    },
  ];
}

const MatchRequest = z.strictObject({
  input: ApplicantMatchInput,
  /** Fixed evaluation clock for tests / demos (ruling: Gate 7 profiles pin `asOf`). */
  asOf: z.iso.datetime({ offset: true }).optional(),
});

/** LOCAL ONLY (same registration gate as above): the matcher on an arbitrary applicant input, with a pinned evaluation clock. */
export function matchDevRoutes(matching: MatchService): RouteSpec[] {
  return [
    {
      method: 'POST',
      path: '/api/v1/dev/match',
      audience: 'public',
      handler: async (c) => {
        const body = await readBody(c, MatchRequest);
        const result = await matching.match(
          body.input,
          body.asOf === undefined ? {} : { asOf: new Date(body.asOf) },
        );
        return c.json(result);
      },
    },
  ];
}
