import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { ApiError, type TelemetryBatch } from '@prometheus/contracts';
import type { CachePort, RateLimitPort, StreamPort } from '@prometheus/infra-ports';
import type { ClockPort, IdGen } from '@prometheus/kernel';
import {
  TELEMETRY_STREAM,
  TELEMETRY_STREAM_MAXLEN,
  TelemetryRejectedError,
  assertClientAuthority,
  assertZeroPiiOrSecrets,
  recordOf,
  type TelemetryRecord,
} from '../domain/rules.js';
import { ServerEventEmitter } from './server-event-emitter.js';
import type { AnalyticsOptOutPort, ParentOrderLookup, TelemetryMaintenance } from './ports.js';

export interface TelemetryServiceDeps {
  readonly stream: StreamPort;
  readonly nonces: CachePort;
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

/**
 * The telemetry engine (ENG-T6 5.2 `tel`): a synchronous gate in front of a stream. A batch is refused whole when it claims server authority or
 * holds anything that looks like a person or a secret; it is dropped silently (and uniformly) when the visitor opted out, sent a Global Privacy
 * Control signal, or presents a dead parent nonce; otherwise each event is appended to `telemetry:ingest` and the drain stores it. Nothing here
 * is authoritative: an analytics outage never fails a student's request.
 */
export class TelemetryService {
  private readonly serverEvents: ServerEventEmitter;

  constructor(private readonly d: TelemetryServiceDeps) {
    this.serverEvents = new ServerEventEmitter(d);
  }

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
    await this.d.stream.append(TELEMETRY_STREAM, { p: JSON.stringify(record) }, TELEMETRY_STREAM_MAXLEN);
  }

  /** A SERVER_AUTHORITATIVE event: see {@link ServerEventEmitter} (the ops-api process composes the same emitter without the rest of the engine). */
  emitServerEvent(
    applicantId: string,
    name: string,
    props: Readonly<Record<string, string | number | boolean>>,
    signals: { readonly globalPrivacyControl: boolean } = { globalPrivacyControl: false },
  ): Promise<void> {
    return this.serverEvents.emit(applicantId, name, props, signals);
  }

  /** The pre-auth session of a browser meets its applicant at sign-in (unless the applicant opted out: the database function refuses). */
  async stitchSession(applicantId: string, sessionId: string): Promise<void> {
    await this.d.maintenance.stitchSession(sessionId, applicantId);
  }

  /** `POST /telemetry/parent-session`: the parent's pay-link token buys an opaque nonce for their page's events. */
  async mintParentNonce(ip: string, token: string): Promise<string> {
    const nonces = this.d.nonces;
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
    if (!NONCE_SHAPE.test(nonce)) return false;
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
