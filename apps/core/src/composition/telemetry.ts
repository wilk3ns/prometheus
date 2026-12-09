import type { CoreConfig } from '@prometheus/config';
import { connectAsTelemetryWriter, type Database } from '@prometheus/db';
import type { ClockPort, IdGen } from '@prometheus/kernel';
import type { CounselorEventsPort } from '../modules/counselor/index.js';
import type { AccessTokenPort, IdentityStore, SignedInHook } from '../modules/identity/index.js';
import {
  KyselyAnalyticsOptOut,
  KyselyApplicantDirectory,
  KyselyTelemetryMaintenance,
  KyselyTelemetrySink,
  TelemetryDrain,
  TelemetryService,
  TelemetryUpkeep,
  telemetryRoutes,
  type ParentOrderLookup,
} from '../modules/tel/index.js';
import type { RouteSpec } from '../http/context.js';
import type { CoreAdapters } from './adapters.js';

/** The delayed second stitch: events of the pre-auth session that were still in the stream when the sign-in happened. */
const SECOND_STITCH_MS = 6_000;

export interface TelemetryWiring {
  readonly service: TelemetryService;
  /** The drain (absent when no stream is composed). `server.ts` ticks it every 3 s. */
  readonly drain: TelemetryDrain | undefined;
  readonly upkeep: TelemetryUpkeep;
  /** Server-authoritative events of the counselor (enums only). */
  readonly counselorEvents: CounselorEventsPort;
  /** The sign-in hook of the identity routes: stitches the browser's pre-auth analytics session to the applicant. */
  readonly onSignedIn: SignedInHook;
  routes(): readonly RouteSpec[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** The telemetry engine's composition (`tel`): the HTTP gate on `app_core`, the drain on its own `telemetry_writer` login (connected lazily). */
export function wireTelemetry(deps: {
  readonly db: Database;
  readonly config: CoreConfig;
  readonly ids: IdGen;
  readonly clock: ClockPort;
  readonly adapters: CoreAdapters;
  readonly parents: ParentOrderLookup;
  readonly tokens: AccessTokenPort;
  readonly identityStore: IdentityStore;
  readonly log: (event: Record<string, unknown>) => void;
}): TelemetryWiring {
  const { adapters, db, log } = deps;
  const maintenance = new KyselyTelemetryMaintenance(db);
  const service = new TelemetryService({
    stream: adapters.telemetryStream,
    nonces: adapters.nonceCache,
    optOut: new KyselyAnalyticsOptOut(db),
    parents: deps.parents,
    maintenance,
    rateLimit: adapters.rateLimit,
    ids: deps.ids,
    clock: deps.clock,
    log,
  });
  const sink = new KyselyTelemetrySink(async () =>
    connectAsTelemetryWriter({
      ...deps.config.postgres,
      user: 'tel_ingest_login',
      password: await adapters.secrets.getSecret('tel_ingest_login_db_password'),
      applicationName: 'telemetry-drain',
      maxConnections: 2,
    }),
  );
  const drain =
    adapters.telemetryStream === undefined
      ? undefined
      : new TelemetryDrain({
          stream: adapters.telemetryStream,
          sink,
          applicants: new KyselyApplicantDirectory(db),
          rateLimit: adapters.rateLimit,
          now: () => deps.clock.now(),
          log,
        });
  const identify = async (authorization: string | undefined): Promise<string | undefined> => {
    const match =
      authorization === undefined ? null : /^Bearer ([A-Za-z0-9._-]{20,4096})$/.exec(authorization);
    const claims = match?.[1] === undefined ? undefined : await deps.tokens.verify(match[1]);
    if (claims === undefined) return undefined;
    const state = await deps.identityStore.findAuthState(claims.applicantId, claims.sessionId);
    return state?.applicantId;
  };
  return {
    service,
    drain,
    upkeep: new TelemetryUpkeep({ maintenance, rateLimit: adapters.rateLimit }),
    counselorEvents: {
      emit: (applicantId, name, props, signals) => {
        void service.emitServerEvent(applicantId, name, props, signals);
      },
    },
    onSignedIn: async (applicantId, analyticsSessionId) => {
      if (analyticsSessionId === undefined || !UUID.test(analyticsSessionId)) return;
      await service.stitchSession(applicantId, analyticsSessionId);
      // the pre-auth events still in the stream are drained a few seconds later: stitch once more then (best effort, never authoritative)
      setTimeout(() => {
        service.stitchSession(applicantId, analyticsSessionId).catch(() => {
          log({ event: 'TELEMETRY_STITCH_FAILED', severity: 'P3' });
        });
      }, SECOND_STITCH_MS).unref();
    },
    routes: () =>
      telemetryRoutes({
        service,
        identify,
        country: (header) => adapters.edge.read(header).ipCountry,
      }),
  };
}
