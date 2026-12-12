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
