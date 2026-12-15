import type { StreamPort } from '@prometheus/infra-ports';
import { sha256Hex, type ClockPort, type IdGen } from '@prometheus/kernel';
import {
  SERVER_EVENT_NAMES,
  TELEMETRY_STREAM,
  TELEMETRY_STREAM_MAXLEN,
  utcDayStart,
} from '../domain/rules.js';
import type { AnalyticsOptOutPort } from './ports.js';

export interface ServerEventEmitterDeps {
  readonly stream: StreamPort;
  readonly optOut: AnalyticsOptOutPort;
  readonly ids: IdGen;
  readonly clock: ClockPort;
  readonly log: (event: Record<string, unknown>) => void;
}

/** A UUID-shaped identifier derived from text: the stable synthetic session of one applicant's server events on one UTC day. */
function syntheticSessionId(applicantId: string, day: string): string {
  const h = sha256Hex(`server-session:${applicantId}:${day}`);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * A SERVER_AUTHORITATIVE event (enums only, no text): the one way the server writes `tel`. Best effort and silent on failure; an applicant who
 * opted out gets none. The server-only names are a closed set. Both HTTP processes compose it: the core inside `TelemetryService`, the ops-api
 * (an operator's `mark-submitted` is the funnel's step 9 too) on its own stream connection.
 */
export class ServerEventEmitter {
  constructor(private readonly d: ServerEventEmitterDeps) {}

  async emit(
    applicantId: string,
    name: string,
    props: Readonly<Record<string, string | number | boolean>>,
    signals: { readonly globalPrivacyControl: boolean } = { globalPrivacyControl: false },
  ): Promise<void> {
    if (!SERVER_EVENT_NAMES.has(name)) return;
    // the visitor's Global Privacy Control signal of the request that caused the event is honoured here too, not only on the client batches
    if (signals.globalPrivacyControl) return;
    try {
      if (await this.d.optOut.isOptedOut(applicantId)) return;
      const now = this.d.clock.now();
      const day = utcDayStart(now).toISOString();
      await this.d.stream.append(
        TELEMETRY_STREAM,
        {
          p: JSON.stringify({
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
          }),
        },
        TELEMETRY_STREAM_MAXLEN,
      );
    } catch {
      this.d.log({ event: 'TELEMETRY_SERVER_EVENT_DROPPED', severity: 'P3', name });
    }
  }
}
