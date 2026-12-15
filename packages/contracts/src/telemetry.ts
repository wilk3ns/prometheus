import { z } from 'zod';
import { RouteText } from './route-text.js';

/**
 * The telemetry wire contracts (T6 M-B2, ENG-T6 5.2 `tel`): flat enum properties only, no keystrokes, no form values, no DOM replay.
 * `authority` is accepted ONLY so that a client claiming `SERVER_AUTHORITATIVE` can be refused with a 400; the server stamps `CLIENT`.
 */
export const TELEMETRY_MAX_BODY_BYTES = 16 * 1024;
export const TELEMETRY_MAX_EVENTS = 20;

export const TelemetryPropKey = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/);
/** A property value is an enum token, a small integer or a boolean: never free text. */
export const TelemetryPropValue = z.union([
  z.string().regex(/^[a-z0-9][a-z0-9_.:-]{0,47}$/),
  z.int().min(-1_000_000).max(1_000_000),
  z.boolean(),
]);
export type TelemetryPropValue = z.infer<typeof TelemetryPropValue>;

/** At most 16 properties and 1 KB of them: far below the database's 2 KB `props_json` CHECK, so a record that passed the gate can always be stored. */
export const TELEMETRY_MAX_PROPS = 16;
export const TELEMETRY_MAX_PROPS_BYTES = 1024;

export const TelemetryEventName = z.string().regex(/^[a-z][a-z0-9_]{2,63}$/);

export const TelemetryEventIn = z.strictObject({
  event_id: z.uuid(),
  name: TelemetryEventName,
  /** When the event happened on the client; the server clamps it to a window around its own clock. */
  occurred_at: z.iso.datetime().optional(),
  path: RouteText(512).optional(),
  props: z
    .record(TelemetryPropKey, TelemetryPropValue)
    .refine((props) => Object.keys(props).length <= TELEMETRY_MAX_PROPS, {
      message: `at most ${TELEMETRY_MAX_PROPS} properties`,
    })
    .refine((props) => new TextEncoder().encode(JSON.stringify(props)).length <= TELEMETRY_MAX_PROPS_BYTES, {
      message: `properties are at most ${TELEMETRY_MAX_PROPS_BYTES} bytes`,
    })
    .optional(),
  authority: z.enum(['CLIENT', 'SERVER_AUTHORITATIVE']).optional(),
});
export type TelemetryEventIn = z.infer<typeof TelemetryEventIn>;

export const TelemetryBatch = z.strictObject({
  session_id: z.uuid(),
  locale: z.enum(['az', 'ru', 'en']).optional(),
  utm_source: z
    .string()
    .regex(/^[a-z0-9_.-]{1,64}$/)
    .optional(),
  utm_medium: z
    .string()
    .regex(/^[a-z0-9_.-]{1,64}$/)
    .optional(),
  utm_campaign: z
    .string()
    .regex(/^[a-z0-9_.-]{1,64}$/)
    .optional(),
  device_class: z.enum(['MOBILE', 'DESKTOP', 'TABLET', 'BOT', 'UNKNOWN']).optional(),
  landing_path: RouteText(512).optional(),
  referrer_host: z
    .string()
    .regex(/^[a-z0-9.-]{1,253}$/)
    .optional(),
  events: z.array(TelemetryEventIn).min(1).max(TELEMETRY_MAX_EVENTS),
});
export type TelemetryBatch = z.infer<typeof TelemetryBatch>;

/** `POST /api/v1/telemetry/parent-session`: a parent's pay-link capability token buys an opaque nonce for their page's events. */
export const ParentSessionRequest = z.strictObject({ token: z.string().min(16).max(256) });
export type ParentSessionRequest = z.infer<typeof ParentSessionRequest>;

/**
 * The nine steps of the Observatory waterfall (docs/08 Module 8 Zone 2, docs/12 Zone 2), with the event name that counts an actor as having reached each (COMM-ARCH-T7-RULINGS section 2).
 * `CLIENT` steps are stated by the browser's telemetry core; `SERVER_AUTHORITATIVE` steps only the server may state (a client that sends one is refused 400 SERVER_AUTHORITY_CLAIMED).
 * One list, so the backend's funnel and the web's emitter can never disagree on a name.
 */
export const FUNNEL_STEPS = [
  { ordinal: 1, eventName: 'landing_engaged_10s', authority: 'CLIENT' },
  { ordinal: 2, eventName: 'account_registered', authority: 'SERVER_AUTHORITATIVE' },
  { ordinal: 3, eventName: 'intake_started', authority: 'CLIENT' },
  { ordinal: 4, eventName: 'intake_completed', authority: 'SERVER_AUTHORITATIVE' },
  { ordinal: 5, eventName: 'match_shortlisted', authority: 'SERVER_AUTHORITATIVE' },
  { ordinal: 6, eventName: 'checkout_started', authority: 'CLIENT' },
  { ordinal: 7, eventName: 'order_paid', authority: 'SERVER_AUTHORITATIVE' },
  { ordinal: 8, eventName: 'stage6_pack_ready', authority: 'SERVER_AUTHORITATIVE' },
  { ordinal: 9, eventName: 'portal_submitted', authority: 'SERVER_AUTHORITATIVE' },
] as const;

export type FunnelStep = (typeof FUNNEL_STEPS)[number];
export type FunnelClientEventName = Extract<FunnelStep, { authority: 'CLIENT' }>['eventName'];
export type FunnelServerEventName = Extract<FunnelStep, { authority: 'SERVER_AUTHORITATIVE' }>['eventName'];

export const FUNNEL_CLIENT_EVENT_NAMES: readonly FunnelClientEventName[] = FUNNEL_STEPS.flatMap((s) =>
  s.authority === 'CLIENT' ? [s.eventName] : [],
);
export const FUNNEL_SERVER_EVENT_NAMES: readonly FunnelServerEventName[] = FUNNEL_STEPS.flatMap((s) =>
  s.authority === 'SERVER_AUTHORITATIVE' ? [s.eventName] : [],
);
