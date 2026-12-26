import { FUNNEL_SERVER_EVENT_NAMES, type TelemetryBatch, type TelemetryEventIn } from '@prometheus/contracts';
import { containsSensitiveText, normalizeRoutePath } from '@prometheus/kernel';

/** The Valkey stream between the HTTP handler and the `telemetry_writer` drain (`MAXLEN 50000`). */
export const TELEMETRY_STREAM = 'telemetry:ingest';
export const TELEMETRY_STREAM_MAXLEN = 50_000;

/**
 * The events only the SERVER may state (`authority = SERVER_AUTHORITATIVE`): a client that sends one of these names, or claims the authority, is
 * refused with a 400. Every property of a server event is an enum token too (a result code, a channel): never a text, never an id of a person.
 */
export const SERVER_EVENT_NAMES: ReadonlySet<string> = new Set([
  'counselor_turn',
  'counselor_short_circuit',
  'counselor_throttled',
  ...FUNNEL_SERVER_EVENT_NAMES,
]);

/** Why a batch was refused (closed codes; the response never echoes the batch). */
export type TelemetryRejection = 'SERVER_AUTHORITY_CLAIMED' | 'PII_OR_SECRET';

export class TelemetryRejectedError extends Error {
  override readonly name = 'TelemetryRejectedError';
  constructor(readonly reason: TelemetryRejection) {
    super(`telemetry batch refused: ${reason}`);
  }
}

/** A long run of lower-case letters and digits is an opaque token or an identifier, not an enum value. */
const OPAQUE_TOKEN = /[a-z0-9]{24,}/u;

/** Every string of the batch that must be an enum token (paths are judged separately, after normalisation). */
function enumTexts(batch: TelemetryBatch): string[] {
  const texts: string[] = [];
  for (const v of [batch.utm_source, batch.utm_medium, batch.utm_campaign, batch.referrer_host])
    if (v !== undefined) texts.push(v);
  for (const e of batch.events) {
    texts.push(e.name);
    for (const [key, value] of Object.entries(e.props ?? {})) {
      texts.push(key);
      if (typeof value === 'string') texts.push(value);
    }
  }
  return texts;
}

/**
 * The synchronous zero-PII / zero-secret assertion (ENG-T6 5.2): nothing a person typed or a credential carried may be stored. Every string of
 * the batch (names, property keys and values, utm, referrer, paths) is read by the SAME detector the feedback scrubber uses (e-mail, phone, card,
 * IBAN, FIN, passport, MRZ, JWT, `/p/` pay link, password, CVV), and an enum value may not be an opaque token. Paths are judged AFTER
 * normalisation (`/p/[REDACTED]`), so a pay link in a path is redacted, not refused.
 */
export function assertZeroPiiOrSecrets(batch: TelemetryBatch): void {
  for (const text of enumTexts(batch))
    if (containsSensitiveText(text) || OPAQUE_TOKEN.test(text))
      throw new TelemetryRejectedError('PII_OR_SECRET');
  const paths = [
    ...(batch.landing_path === undefined ? [] : [batch.landing_path]),
    ...batch.events.flatMap((e) => (e.path === undefined ? [] : [e.path])),
  ];
  for (const path of paths) {
    // a path the normaliser cannot read (over-encoded, invalid escape) is stored as NULL: there is nothing to leak
    const normalized = normalizeRoutePath(path);
    // `/p/[REDACTED]` is the normaliser's own placeholder for a pay-link capability: it is the redaction, not a leak
    if (normalized !== null && containsSensitiveText(normalized.replace('/p/[REDACTED]', '/p')))
      throw new TelemetryRejectedError('PII_OR_SECRET');
  }
}

/** A client can never state server authority, and the server-only names are not the client's to send. */
export function assertClientAuthority(batch: TelemetryBatch): void {
  for (const e of batch.events)
    if (e.authority === 'SERVER_AUTHORITATIVE' || SERVER_EVENT_NAMES.has(e.name))
      throw new TelemetryRejectedError('SERVER_AUTHORITY_CLAIMED');
}

const CLOCK_WINDOW_MS = 24 * 3_600_000;

/** The client clock is a hint: an instant more than a day away from the server's is the server's. */
export function clampOccurredAt(claimed: string | undefined, now: Date): Date {
  if (claimed === undefined) return now;
  const at = new Date(claimed);
  return Number.isNaN(at.getTime()) || Math.abs(at.getTime() - now.getTime()) > CLOCK_WINDOW_MS ? now : at;
}

/** The UTC day start of an instant: the `started_at` of a session row (one row per session and day, so an insert is idempotent without a read). */
export function utcDayStart(at: Date): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
}

/** What the drain stores for one event (one stream entry; its zod twin is `TelemetryRecordSchema`). */
export interface TelemetryRecord {
  readonly session: {
    readonly sessionId: string;
    readonly startedAt: string;
    readonly applicantId: string | null;
    readonly isParentSession: boolean;
    readonly locale: 'az' | 'ru' | 'en' | null;
    readonly countryIso2: string | null;
    readonly deviceClass: 'MOBILE' | 'DESKTOP' | 'TABLET' | 'BOT' | 'UNKNOWN';
    readonly utmSource: string | null;
    readonly utmMedium: string | null;
    readonly utmCampaign: string | null;
    readonly landingPathNorm: string | null;
    readonly referrerHost: string | null;
  };
  readonly event: {
    readonly eventId: string;
    readonly occurredAt: string;
    readonly applicantId: string | null;
    readonly name: string;
    readonly authority: 'CLIENT' | 'SERVER_AUTHORITATIVE';
    readonly pathNorm: string | null;
    readonly props: Readonly<Record<string, string | number | boolean>>;
  };
}

export interface RecordContext {
  readonly now: Date;
  readonly applicantId: string | null;
  readonly isParentSession: boolean;
  readonly countryIso2: string | null;
}

/**
 * What the edge says about the country is stored only when it is a two-letter code (the record schema and the `analytics_session` check). The edge also reports `T1` (Tor) to the checkout
 * gate, which is not a country: it is no analytics country, so the session carries NULL instead of a value the record schema would refuse (a refused record stalls the stream drain).
 */
export function analyticsCountry(raw: string | null): string | null {
  return raw !== null && /^[A-Za-z]{2}$/.test(raw) ? raw : null;
}

export function recordOf(batch: TelemetryBatch, e: TelemetryEventIn, ctx: RecordContext): TelemetryRecord {
  const occurredAt = clampOccurredAt(e.occurred_at, ctx.now);
  return {
    session: {
      sessionId: batch.session_id,
      startedAt: utcDayStart(occurredAt).toISOString(),
      applicantId: ctx.applicantId,
      isParentSession: ctx.isParentSession,
      locale: batch.locale ?? null,
      countryIso2: analyticsCountry(ctx.countryIso2),
      deviceClass: batch.device_class ?? 'UNKNOWN',
      utmSource: batch.utm_source ?? null,
      utmMedium: batch.utm_medium ?? null,
      utmCampaign: batch.utm_campaign ?? null,
      landingPathNorm: batch.landing_path === undefined ? null : normalizeRoutePath(batch.landing_path),
      referrerHost: batch.referrer_host ?? null,
    },
    event: {
      eventId: e.event_id,
      occurredAt: occurredAt.toISOString(),
      applicantId: ctx.applicantId,
      name: e.name,
      authority: 'CLIENT',
      pathNorm: e.path === undefined ? null : normalizeRoutePath(e.path),
      props: e.props ?? {},
    },
  };
}
