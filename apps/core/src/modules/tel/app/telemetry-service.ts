import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { ApiError, type TelemetryBatch } from '@prometheus/contracts';
import type { CachePort, RateLimitPort, StreamPort } from '@prometheus/infra-ports';
import { sha256Hex, type ClockPort, type IdGen } from '@prometheus/kernel';
import {
  SERVER_EVENT_NAMES,
  TELEMETRY_STREAM,
  TELEMETRY_STREAM_MAXLEN,
  TelemetryRejectedError,
  assertClientAuthority,
  assertZeroPiiOrSecrets,
  recordOf,
  utcDayStart,
  type TelemetryRecord,
} from '../domain/rules.js';
import type { AnalyticsOptOutPort, ParentOrderLookup, TelemetryMaintenance } from './ports.js';

export interface TelemetryServiceDeps {
  /** Absent = the ingest answers 503 (the stream is not composed). */
  readonly stream: StreamPort | undefined;
  /** Absent = parent sessions answer 503. */
  readonly nonces: CachePort | undefined;
  readonly optOut: AnalyticsOptOutPort;
  readonly parents: ParentOrderLookup;
  readonly maintenance: TelemetryMaintenance;
  readonly rateLimit: RateLimitPort;
  readonly ids: IdGen;
  readonly clock: ClockPort;
  readonly log: (event: Record<string, unknown>) => void;
}

/** What the HTTP edge knows about one ingest request (never the body). */
export interface IngestContext {
  /** The authenticated applicant, when the request carried a valid bearer token. */
  readonly applicantId: string | undefined;
  /** The opaque parent nonce (`x-ptn`), when the page is a parent's. */
  readonly parentNonce: string | undefined;
  readonly countryIso2: string | undefined;
  /** `Sec-GPC: 1`: the browser says the visitor does not consent to analytics. */
  readonly globalPrivacyControl: boolean;
  readonly ip: string;
}

const INGEST_LIMIT_PER_MINUTE = 120;
const PARENT_SESSION_LIMIT_PER_MINUTE = 10;
/** How long a parent's opaque nonce lives (it dies earlier when the order is paid or revoked). */
export const PTN_TTL_SECONDS = 24 * 3_600;
const ptnKey = (nonce: string): string => `ptn:${nonce}`;
/** What a nonce stands for: ONE link of ONE order. A regenerated link revokes the old one, and so it kills the nonces minted from it. */
const PtnBinding = z.strictObject({ orderId: z.string().min(1), linkId: z.string().min(1) });
const NONCE_SHAPE = /^[A-Za-z0-9_-]{32}$/u;

/** A UUID-shaped identifier derived from text: the stable synthetic session of one applicant's server events on one UTC day. */
function syntheticSessionId(applicantId: string, day: string): string {
  const h = sha256Hex(`server-session:${applicantId}:${day}`);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * The telemetry engine (ENG-T6 5.2 `tel`): a synchronous gate in front of a stream. A batch is refused whole when it claims server authority or
 * holds anything that looks like a person or a secret; it is dropped silently (and uniformly) when the visitor opted out, sent a Global Privacy
 * Control signal, or presents a dead parent nonce; otherwise each event is appended to `telemetry:ingest` and the drain stores it. Nothing here
 * is authoritative: an analytics outage never fails a student's request.
 */
export class TelemetryService {
  constructor(private readonly d: TelemetryServiceDeps) {}

  /** `POST /telemetry/events`. Returns normally for "accepted" and for "silently dropped" alike (the caller answers 204 for both). */
  async ingest(batch: TelemetryBatch, ctx: IngestContext): Promise<void> {
    const rate = await this.d.rateLimit.hit(`tel:ip:${ctx.ip}`, INGEST_LIMIT_PER_MINUTE, 60);
    if (!rate.allowed)
      throw new ApiError('RATE_LIMITED', undefined, { retryAfterSeconds: rate.retryAfterSeconds });
    try {
      assertClientAuthority(batch);
      assertZeroPiiOrSecrets(batch);
    } catch (error) {
      if (error instanceof TelemetryRejectedError)
        throw new ApiError('VALIDATION_FAILED', 'telemetry batch refused', {
          fieldErrors: [{ path: 'events', message: error.reason.toLowerCase() }],
        });
      throw error;
    }
    const stream = this.d.stream;
    if (stream === undefined) throw new ApiError('SERVICE_UNAVAILABLE');
    if (ctx.globalPrivacyControl) return;

    let applicantId: string | null = null;
    let isParentSession = false;
    if (ctx.parentNonce !== undefined) {
      // a parent page: the nonce decides, never the bearer; invalid, expired and dead nonces are all the same silence
      if (!(await this.parentNonceLive(ctx.parentNonce))) return;
      isParentSession = true;
    } else if (ctx.applicantId !== undefined) {
      if (await this.d.optOut.isOptedOut(ctx.applicantId)) return;
      applicantId = ctx.applicantId;
    }

    const now = this.d.clock.now();
    for (const e of batch.events)
      await this.append(
        recordOf(batch, e, { now, applicantId, isParentSession, countryIso2: ctx.countryIso2 ?? null }),
      );
  }

  private async append(record: TelemetryRecord): Promise<void> {
    const stream = this.d.stream;
    if (stream === undefined) throw new ApiError('SERVICE_UNAVAILABLE');
    await stream.append(TELEMETRY_STREAM, { p: JSON.stringify(record) }, TELEMETRY_STREAM_MAXLEN);
  }

  /**
   * A SERVER_AUTHORITATIVE event (enums only, no text): the one way the server writes `tel`. Best effort and silent on failure; an applicant who
   * opted out gets none. The server-only names are a closed set.
   */
  async emitServerEvent(
    applicantId: string,
    name: string,
    props: Readonly<Record<string, string | number | boolean>>,
    signals: { readonly globalPrivacyControl: boolean } = { globalPrivacyControl: false },
  ): Promise<void> {
    if (this.d.stream === undefined || !SERVER_EVENT_NAMES.has(name)) return;
    // the visitor's Global Privacy Control signal of the request that caused the event is honoured here too, not only on the client batches
    if (signals.globalPrivacyControl) return;
    try {
      if (await this.d.optOut.isOptedOut(applicantId)) return;
      const now = this.d.clock.now();
      const day = utcDayStart(now).toISOString();
      await this.append({
        session: {
          sessionId: syntheticSessionId(applicantId, day),
          startedAt: day,
          applicantId,
          isParentSession: false,
          locale: null,
          countryIso2: null,
          deviceClass: 'UNKNOWN',
          utmSource: null,
          utmMedium: null,
          utmCampaign: null,
          landingPathNorm: null,
          referrerHost: null,
        },
        event: {
          eventId: this.d.ids.next(),
          occurredAt: now.toISOString(),
          applicantId,
          name,
          authority: 'SERVER_AUTHORITATIVE',
          pathNorm: null,
          props,
        },
      });
    } catch {
      this.d.log({ event: 'TELEMETRY_SERVER_EVENT_DROPPED', severity: 'P3', name });
    }
  }

  /** The pre-auth session of a browser meets its applicant at sign-in (unless the applicant opted out: the database function refuses). */
  async stitchSession(applicantId: string, sessionId: string): Promise<void> {
    await this.d.maintenance.stitchSession(sessionId, applicantId);
  }

  /** `POST /telemetry/parent-session`: the parent's pay-link token buys an opaque nonce for their page's events. */
  async mintParentNonce(ip: string, token: string): Promise<string> {
    const nonces = this.d.nonces;
    if (nonces === undefined) throw new ApiError('SERVICE_UNAVAILABLE');
    const rate = await this.d.rateLimit.hit(`tel:ptn:${ip}`, PARENT_SESSION_LIMIT_PER_MINUTE, 60);
    if (!rate.allowed)
      throw new ApiError('RATE_LIMITED', undefined, { retryAfterSeconds: rate.retryAfterSeconds });
    const order = await this.d.parents.resolve(token);
    if (order === undefined || !order.open) throw new ApiError('LINK_GONE');
    // a nonce lives at most 24 h and never past its link
    const ttl = Math.min(
      PTN_TTL_SECONDS,
      Math.floor((order.linkExpiresAt.getTime() - this.d.clock.now().getTime()) / 1000),
    );
    if (ttl <= 0) throw new ApiError('LINK_GONE');
    const nonce = randomBytes(24).toString('base64url');
    await nonces.set(ptnKey(nonce), JSON.stringify({ orderId: order.orderId, linkId: order.linkId }), ttl);
    return nonce;
  }

  /**
   * Whether a parent's nonce is live NOW: its link is still the order's live link (order waiting for the parent, link ACTIVE, not expired). It is
   * judged on every use, so a payment, a revocation, a regenerated link and an expiry all end it without commerce knowing the telemetry exists.
   */
  private async parentNonceLive(nonce: string): Promise<boolean> {
    const nonces = this.d.nonces;
    if (nonces === undefined || !NONCE_SHAPE.test(nonce)) return false;
    const stored = await nonces.get(ptnKey(nonce));
    if (stored === undefined) return false;
    let binding: z.infer<typeof PtnBinding>;
    try {
      binding = PtnBinding.parse(JSON.parse(stored));
    } catch {
      await nonces.delete(ptnKey(nonce));
      return false;
    }
    if (await this.d.parents.isLive(binding.orderId, binding.linkId)) return true;
    await nonces.delete(ptnKey(nonce));
    return false;
  }
}
