import { z } from 'zod';
import {
  RouteText,
  TelemetryEventName,
  TelemetryPropKey,
  TelemetryPropValue,
  TELEMETRY_MAX_PROPS,
  TELEMETRY_MAX_PROPS_BYTES,
} from '@prometheus/contracts';
import type { TelemetryRecord } from './rules.js';

/** The longest stream entry the drain accepts: far above any record the gate lets in (props are capped at 1 KB), far below a runaway entry. */
export const MAX_RECORD_JSON_CHARS = 8 * 1024;

const Token = (pattern: RegExp) => z.string().regex(pattern).nullable();

/**
 * What a stream entry must be to be written: the exact shape `recordOf` / `emitServerEvent` produce. The stream is a queue another replica (or an
 * older build) filled, so the drain does not trust what it reads: an entry that is not this shape is counted as dropped, never sent to the database
 * (where, say, a bad uuid would fail the whole batch with a non-constraint error and stall the drain).
 */
export const TelemetryRecordSchema: z.ZodType<TelemetryRecord> = z.strictObject({
  session: z.strictObject({
    sessionId: z.uuid(),
    startedAt: z.iso.datetime(),
    applicantId: z.uuid().nullable(),
    isParentSession: z.boolean(),
    locale: z.enum(['az', 'ru', 'en']).nullable(),
    countryIso2: z
      .string()
      .regex(/^[A-Za-z]{2}$/)
      .nullable(),
    deviceClass: z.enum(['MOBILE', 'DESKTOP', 'TABLET', 'BOT', 'UNKNOWN']),
    utmSource: Token(/^[a-z0-9_.-]{1,64}$/),
    utmMedium: Token(/^[a-z0-9_.-]{1,64}$/),
    utmCampaign: Token(/^[a-z0-9_.-]{1,64}$/),
    landingPathNorm: RouteText(256).nullable(),
    referrerHost: Token(/^[a-z0-9.-]{1,253}$/),
  }),
  event: z.strictObject({
    eventId: z.uuid(),
    occurredAt: z.iso.datetime(),
    applicantId: z.uuid().nullable(),
    name: TelemetryEventName,
    authority: z.enum(['CLIENT', 'SERVER_AUTHORITATIVE']),
    pathNorm: RouteText(256).nullable(),
    props: z
      .record(TelemetryPropKey, TelemetryPropValue)
      .refine((props) => Object.keys(props).length <= TELEMETRY_MAX_PROPS)
      // the same 1 KB cap as the wire contract: an entry another replica or an older build wrote is held to it too
      .refine((props) => new TextEncoder().encode(JSON.stringify(props)).length <= TELEMETRY_MAX_PROPS_BYTES),
  }),
});

/** The record a stream entry holds, or `undefined` when it is not a valid one. */
export function parseTelemetryRecord(raw: string | undefined): TelemetryRecord | undefined {
  if (raw === undefined || raw.length > MAX_RECORD_JSON_CHARS) return undefined;
  try {
    const parsed = TelemetryRecordSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}
