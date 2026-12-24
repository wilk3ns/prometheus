import { isCopyKey } from '@prometheus/copy';
import { KyselyCampaignAdmin, KyselyPricingAdmin } from '../../src/modules/commerce/index.js';
import { SALE_COPY_KEYS } from '../../src/modules/commerce/domain/campaign-policy.js';
import type { MarginAssumptions } from '../../src/modules/commerce/domain/margin.js';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ADMIN_ROLES, type AdminRole } from '@prometheus/contracts';
import { recordRouteSuccess } from './route-success.js';
import { connectAs, connectAsMigratorCli, connectAsOpsApi, type Database } from '@prometheus/db';
import { itConnection } from '@prometheus/db/testing';
import { SoftAuthenticator } from '@prometheus/infra-adapters/testing';
import { SimpleWebAuthnVerifier } from '@prometheus/infra-adapters/webauthn';
import type { RateLimitPort, WebAuthnRequestOptions } from '@prometheus/infra-ports';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { startBackgroundJobs } from '@prometheus/serve';
import {
  auditIpHmac,
  composeIntelligence,
  composeMoneyOps,
  composeResolutionOps,
  directorySearchKeys,
} from '../../src/composition/ops-api.js';
import { FieldDigester } from '../../src/modules/compliance/index.js';
import { IdentityCrypto, canonicalEmail } from '../../src/modules/identity/index.js';
import { ClientAddressGate } from '../../src/http/client-address.js';
import { buildOpsApp, type BuiltOpsApp } from '../../src/http/ops-app.js';
import {
  EnrollmentService,
  Es256OpsSessionTokens,
  KyselyAdminStore,
  KyselyCrawlerAdminReader,
  KyselyDirectoryReader,
  KyselyEconomicsReader,
  KyselyStudioReader,
  KyselyTicketStore,
  KyselyCuratorInbox,
  KyselyFlagStore,
  KyselyProvisioningStore,
  OPS_SESSION_COOKIE,
  KyselyRolePermissionStore,
  type SecurityEvent,
} from '../../src/modules/admin/index.js';
import {
  KyselyApplicantOrders,
  KyselyRefundApprover,
  ObligationWriter,
} from '../../src/modules/commerce/index.js';
import type { PaymentPort, VaultBlobReaderPort } from '@prometheus/infra-ports';
import { HmacRecipientHasher, KyselyThreadTakeover } from '../../src/modules/msg/index.js';
import { KyselyBreakerClear, KyselyChannelSpend } from '../../src/modules/econ/index.js';
import { KyselyExperimentAdmin } from '../../src/modules/tel/index.js';
import { wireSecurityWatch } from '../../src/composition/security-watch.js';
import { TicketIncidentSink } from '../../src/modules/ops/index.js';

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
/** The key of the recipient identifier the harness's staff messages carry (a test recomputes the HMAC with it). */
export const IT_RECIPIENT_HASHER = new HmacRecipientHasher(randomBytes(32));
export const RP_ID = 'ops.it.example.eu';
export const ORIGIN = 'https://ops.it.example.eu';

function secret(name: string, fallback: string): string {
  const file = join(process.env['SECRETS_DIR'] ?? `${REPO}.secrets`, name);
  return existsSync(file) ? readFileSync(file, 'utf8').trim() : fallback;
}

/** The e-mail pepper of the harness's directory search: the local secret when the file exists (the identity module's own), else a fixed one. */
const IT_EMAIL_PEPPER = secret('identity_email_pepper', 'it-email-pepper-'.repeat(3));
const itSearchKeys = directorySearchKeys({ emailPepper: IT_EMAIL_PEPPER, auditKey: 'it-ip-key' });
/** The identity module's own crypto (the object `AuthService` writes `email_canonical_hmac` with): the fixtures seed through it, so a drift of the directory search from the identity derivation turns the lookups red. */
const itIdentityCrypto = new IdentityCrypto({
  email: IT_EMAIL_PEPPER,
  anchor: 'it-anchor-pepper-'.repeat(2),
  ip: 'it-ip-pepper-'.repeat(3),
});
/** `identity.applicant.email_canonical_hmac` of an e-mail exactly as the identity module writes it. */
export const itEmailHmac = (email: string): string => itIdentityCrypto.emailHmac(canonicalEmail(email));

export const allowAllLimiter: RateLimitPort = {
  hit: () => Promise.resolve({ allowed: true, retryAfterSeconds: 0 }),
  peek: () => Promise.resolve({ allowed: true, retryAfterSeconds: 0 }),
  startCooldown: () => Promise.resolve(true),
  cooldownActive: () => Promise.resolve(false),
  endCooldown: () => Promise.resolve(),
  close: () => Promise.resolve(),
};

export interface TestAdmin {
  readonly id: string;
  readonly role: AdminRole;
  readonly email: string;
  readonly auth: SoftAuthenticator;
}

export interface OpsApiIt {
  readonly built: BuiltOpsApp;
  readonly db: Database;
  readonly provisioning: Database;
  readonly enrollment: EnrollmentService;
  readonly store: KyselyAdminStore;
  /** The student-side key material of a token the ops-api must refuse. */
  readonly foreignTokens: Es256OpsSessionTokens;
  /** Every security event the ops-api recorded (zero PII: a kind and a reason enum). */
  readonly events: SecurityEvent[];
  /** The funnel events an operator's action told the analytics engine, after its commit (the harness records them instead of writing a stream). */
  readonly emitted: { readonly applicantId: string; readonly name: string }[];
  admin(role: AdminRole, auth?: SoftAuthenticator): Promise<TestAdmin>;
  login(admin: TestAdmin): Promise<string>;
  request(
    method: string,
    path: string,
    init?: {
      token?: string;
      body?: unknown;
      ip?: string;
      /** The `Origin` header of a non-GET request: the ops origin by default (a browser always sends it); `null` sends none. */
      origin?: string | null;
      /** A Bearer header: since ADR-S-T7-08 the ops-api reads no such transport (a control sends one and expects a 401). */
      bearer?: string;
    },
  ): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }>;
  stepUpOptions(
    token: string,
    actionType: string,
    payload: Record<string, unknown>,
  ): Promise<{ status: number; options: WebAuthnRequestOptions | undefined }>;
  close(): Promise<void>;
}

const es256Jwk = (): string => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return JSON.stringify({
    ...privateKey.export({ format: 'jwk' }),
    kid: `it-${randomBytes(4).toString('hex')}`,
  });
};

/** The ops-api over the REAL database as `ops_api_server`, with provisioning through the real migrator CLI path and a software authenticator. */
/** The real ops-api login's connection options (the IT database, the local secret): the one place an IT learns that login's password. */
export function opsApiLoginOptions(
  applicationName: string,
  maxConnections: number,
): Parameters<typeof connectAsOpsApi>[0] {
  const conn = itConnection('app_core');
  return {
    host: conn.host,
    port: conn.port,
    database: conn.database,
    user: 'ops_api_server',
    password: secret('ops_api_server_db_password', 'dev_ops_api_server'),
    applicationName,
    maxConnections,
  };
}

/** The vendor facts of the settlement rules: a test that resolves an obligation hands in the dispute and refund lists it wants the vendor to report (none by default). */
export type VendorFactsFake = Pick<PaymentPort, 'listDisputes' | 'listRefunds'>;
const noVendorFacts: VendorFactsFake = {
  listDisputes: () => Promise.resolve([]),
  listRefunds: () => Promise.resolve([]),
};

export async function openOpsApiIt(
  overrides: {
    rateLimit?: RateLimitPort;
    payments?: VendorFactsFake;
    /** The process has no read-only vendor key (H-2): the settlement CLAIM / SETTLE routes answer 503. */
    noVendorKey?: true;
    vaultReader?: VaultBlobReaderPort;
    /** The cost model of the price and campaign margin proofs (default: the production assumption). */
    margin?: MarginAssumptions;
    /** The copy gate of a campaign proposal (default: the pack plus the sale keys, which are not imported yet, so the ITs can propose a sale). */
    hasCopy?: (key: string) => boolean;
    /** The address policy of the app (default: the dev-test header rule, never required). */
    clientAddress?: ClientAddressGate;
    /** The core is down: nobody verifies a submitted step-up (T8 P13b). */
    withoutCore?: true;
  } = {},
): Promise<OpsApiIt> {
  execFileSync(process.execPath, [`${REPO}scripts/db.mjs`, 'dev-roles'], { env: process.env, stdio: 'pipe' });
  const conn = itConnection('app_core');
  const db = await connectAsOpsApi(opsApiLoginOptions('it-ops-api', 6));
  const provisioning = await connectAsMigratorCli({
    host: conn.host,
    port: conn.port,
    database: conn.database,
    user: 'migrator_local',
    password: secret('migrator_local_db_password', 'dev_migrator_local'),
    applicationName: 'it-ops-admin',
  });
  const nowSeconds = (): number => Math.floor(Date.now() / 1000);
  const tokens = await Es256OpsSessionTokens.fromPrivateJwk(es256Jwk(), nowSeconds);
  const foreignTokens = await Es256OpsSessionTokens.fromPrivateJwk(es256Jwk(), nowSeconds);
  const ids = createUuidV7Generator(systemClock);
  const verifier = new SimpleWebAuthnVerifier();
  const store = new KyselyAdminStore(db);
  const events: SecurityEvent[] = [];
  const emitted: { applicantId: string; name: string }[] = [];
  const incidents = new TicketIncidentSink(db, ids);
  const built = buildOpsApp({
    store,
    verifier,
    tokens,
    rateLimit: overrides.rateLimit ?? allowAllLimiter,
    ids,
    threads: new KyselyThreadTakeover(ids),
    refunds: new KyselyRefundApprover(new ObligationWriter(ids, () => undefined), incidents),
    incidents,
    rolePermissions: new KyselyRolePermissionStore(db),
    flags: new KyselyFlagStore(),
    breakers: new KyselyBreakerClear(),
    curatorInbox: new KyselyCuratorInbox(),
    crawler: new KyselyCrawlerAdminReader(db),
    directory: new KyselyDirectoryReader(),
    applicantOrders: new KyselyApplicantOrders(),
    economics: new KyselyEconomicsReader(),
    growth: { experiments: new KyselyExperimentAdmin(), channelSpend: new KyselyChannelSpend() },
    pricing: new KyselyPricingAdmin(undefined, overrides.margin),
    campaigns: new KyselyCampaignAdmin({
      hasCopy: overrides.hasCopy ?? ((key) => isCopyKey(key) || SALE_COPY_KEYS.some((k) => k === key)),
      ...(overrides.margin === undefined ? {} : { margin: overrides.margin }),
    }),
    tickets: new KyselyTicketStore(),
    studio: new KyselyStudioReader(),
    intelligence: composeIntelligence(),
    serverEvents: { emit: (applicantId, name) => void emitted.push({ applicantId, name }) },
    ...composeResolutionOps({
      db,
      ids,
      now: () => new Date(),
      digester: new FieldDigester(secret('compliance_digest_key', 'it-digest-key-'.repeat(4))),
      recipientHasher: IT_RECIPIENT_HASHER,
      incidents,
      log: () => undefined,
      ...(overrides.vaultReader === undefined ? {} : { vaultReader: overrides.vaultReader }),
    }),
    money: composeMoneyOps({
      db,
      ids,
      incidents,
      log: () => undefined,
      payments: overrides.noVendorKey === true ? undefined : (overrides.payments ?? noVendorFacts),
    }),
    crawlerPolicy: { publicBaseDomain: 'it.example.eu', fixtureHosts: [] },
    events: { record: (event) => void events.push(event) },
    rpId: RP_ID,
    origin: ORIGIN,
    ipHmac: auditIpHmac('it-ip-key'),
    directorySearch: itSearchKeys,
    clientAddress:
      overrides.clientAddress ??
      new ClientAddressGate(
        { source: 'header', header: 'cf-connecting-ip', required: false },
        () => undefined,
      ),
  });
  const enrollment = new EnrollmentService({
    store: new KyselyProvisioningStore(provisioning),
    verifier,
    ids,
    clock: systemClock,
    rpId: RP_ID,
    origin: ORIGIN,
  });

  // the other half of every step-up (0041): the core's verifier, as its own login, looking a little more often than in production
  const coreDb = await connectAs('app_core', conn);
  const securityWatch = wireSecurityWatch({
    db: coreDb,
    ids,
    opsWebAuthn: { rpId: RP_ID, origin: ORIGIN },
    now: () => new Date(),
    log: () => undefined,
  });
  const core = startBackgroundJobs(
    overrides.withoutCore === true
      ? []
      : [
          {
            name: 'step-up-verify',
            intervalMs: 20,
            run: () => securityWatch.stepUps.run(),
            onError: (error) => console.error('step-up-verify', error),
          },
        ],
    () => undefined,
  );

  const request: OpsApiIt['request'] = async (method, path, init = {}) => {
    const res = await built.fetch(
      new Request(`http://ops.test${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          'cf-connecting-ip': init.ip ?? '203.0.113.7',
          ...(init.token === undefined ? {} : { cookie: `${OPS_SESSION_COOKIE}=${init.token}` }),
          ...(init.bearer === undefined ? {} : { authorization: `Bearer ${init.bearer}` }),
          ...(method === 'GET' || init.origin === null ? {} : { origin: init.origin ?? ORIGIN }),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      }),
    );
    const text = await res.text();
    recordRouteSuccess(method, path, res.status);
    return {
      status: res.status,
      body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>),
      headers: res.headers,
    };
  };

  return {
    built,
    db,
    provisioning,
    enrollment,
    store,
    foreignTokens,
    events,
    emitted,
    request,
    async admin(role, auth = new SoftAuthenticator()) {
      const email = `${role.toLowerCase()}-${randomUUID().slice(0, 8)}@it.example.eu`;
      const { id } = await enrollment.create({
        email,
        displayName: `IT ${role}`,
        role,
        reason: 'it fixture',
      });
      const state = await enrollment.enrollStart(email);
      await enrollment.enrollFinish(state, auth.register(state.options, ORIGIN), 'it fixture');
      return { id, role, email, auth };
    },
    async login(admin) {
      const options = await request('POST', '/api/v1/admin/auth/login/options');
      const verify = await request('POST', '/api/v1/admin/auth/login/verify', {
        body: { assertion: admin.auth.assert(options.body as unknown as WebAuthnRequestOptions, ORIGIN) },
      });
      if (verify.status !== 200)
        throw new Error(`login refused: ${verify.status} ${JSON.stringify(verify.body)}`);
      return sessionTokenOf(verify.headers);
    },
    async stepUpOptions(token, actionType, payload) {
      const res = await request('POST', '/api/v1/admin/step-up/options', {
        token,
        body: { action_type: actionType, payload },
      });
      return {
        status: res.status,
        options: res.status === 200 ? (res.body as unknown as WebAuthnRequestOptions) : undefined,
      };
    },
    async close() {
      await core.stop();
      await coreDb.destroy();
      await db.destroy();
      await provisioning.destroy();
    },
  };
}

/** The value of the `__Host-ops_session` cookie a response sets (the helper's "token"); throws when the response sets none or sets it unsafely. */
export function sessionTokenOf(headers: Headers): string {
  const line = headers.getSetCookie().find((c) => c.startsWith(`${OPS_SESSION_COOKIE}=`));
  if (line === undefined) throw new Error('the response set no ops session cookie');
  return line.slice(OPS_SESSION_COOKIE.length + 1).split(';')[0] ?? '';
}

export const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
export const ALL_ROLES: readonly AdminRole[] = ADMIN_ROLES;
