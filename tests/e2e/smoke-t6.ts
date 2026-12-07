/**
 * `pnpm smoke:t6` — ENG-T6 M-0 stage against `docker compose up --wait` (no application process: M-0 ships no new route). It proves, on the
 * LIVE database and the built registry, the three M-0 invariants that no unit test can see:
 *   1. the registry snapshot (version, exact row count, kinds) is the frozen one, deep-frozen at runtime, and covers both golden programs;
 *   2. every wiki university / city slug in the database is mintable as a durable `WikiNodeRef` (a non-conforming one fails WF-02 closed);
 *   3. `dbos_core` holds nothing a canary scan can find (snapshot / identity / expiry keys, the canary applicant's values) after the
 *      journeys `smoke:t5` ran against it (run `smoke:t5` first: this stage reads what U-2 left behind).
 * It is deliberately small and read-only: the canary applicant journey through the real workflows is `dbos-canary` in the IT suite.
 *
 * `tests/e2e/smoke-t6.ts` is a STAGE REGISTRY (TC-19 6): each sub-milestone appends its stage and `pnpm smoke:t6` runs every registered stage in order.
 *   s0 (M-0)  T1-T5 regression anchors + the `dbos_core` canary scan        s1 (M-A1) the e-mail outbox over the real HTTP surface (below)
 */
import { spawn } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { signSvix } from '../../apps/core/src/modules/msg/domain/svix.js';
import { makeCanaryApplicant, scanDbosCore } from '../../packages/db/test/dbos-canary.js';
import { extractDocuments } from '../../apps/core/src/modules/apps/domain/blueprint.js';
import {
  REQUIREMENT_REGISTRY,
  REQUIREMENT_REGISTRY_VERSION,
  registryHandlingOf,
} from '../../apps/core/src/modules/vault/domain/requirement-registry.js';
import { GOLDEN_FILES, goldenPath } from './test/support/golden.js';
import {
  BASE,
  PORT,
  ROOT,
  StepFailed,
  adminQuery,
  check,
  mailsTo,
  run,
  secret,
  setSmokeTag,
  sleep,
  step,
  waitFor,
} from './support/smoke-kit.js';

setSmokeTag('t6');
const log = (line: string): void => console.log(`[smoke:t6] ${line}`);

async function stageS0(): Promise<void> {
  await step('0 stack up (compose --wait) and migrations', () => {
    run('docker', ['compose', '-f', 'deploy/compose/compose.yaml', 'up', '-d', '--wait']);
    run(process.execPath, ['scripts/db.mjs', 'migrate']);
  });

  await step(
    '1 registry snapshot: version, 33 rows, deep-frozen, both goldens fully classified, an unknown code is UNCLASSIFIED',
    () => {
      check(REQUIREMENT_REGISTRY_VERSION === 1, 'registry version 1', REQUIREMENT_REGISTRY_VERSION);
      check(
        Object.keys(REQUIREMENT_REGISTRY).length === 33,
        'registry has 33 rows',
        Object.keys(REQUIREMENT_REGISTRY).length,
      );
      check(Object.isFrozen(REQUIREMENT_REGISTRY), 'registry map is frozen');
      check(
        Object.values(REQUIREMENT_REGISTRY).every((r) => Object.isFrozen(r)),
        'every registry row is frozen',
      );
      const kinds = new Map<string, number>();
      for (const row of Object.values(REQUIREMENT_REGISTRY))
        kinds.set(row.kind, (kinds.get(row.kind) ?? 0) + 1);
      log(`  kinds: ${JSON.stringify(Object.fromEntries(kinds))}`);
      check((kinds.get('PASSPORT') ?? 0) === 2, 'two passport codes');
      for (const file of GOLDEN_FILES) {
        const json = JSON.parse(readFileSync(goldenPath(file), 'utf8')) as Record<string, unknown>;
        const spec = json['layer_4_program_season_spec'];
        if (typeof spec !== 'object' || spec === null) continue;
        for (const d of extractDocuments(spec as Record<string, unknown>))
          check(
            registryHandlingOf(d.requirement_code).kind !== 'UNCLASSIFIED',
            `${file}: ${d.requirement_code} is classified`,
          );
      }
      check(
        registryHandlingOf('ZZ_SMOKE_UNKNOWN').kind === 'UNCLASSIFIED',
        'an unknown code is UNCLASSIFIED',
      );
    },
  );

  await step('2 slug query: every wiki university / city id is a mintable WikiNodeRef', () => {
    const bad = adminQuery(
      `SELECT count(*) FROM (SELECT id FROM wiki.university WHERE id !~ '^[a-z0-9-]{1,64}$' UNION ALL SELECT id FROM wiki.city_profile WHERE id !~ '^[A-Z]{2}-[A-Z0-9-]{1,61}$') s`,
    );
    check(bad === '0', 'no non-conforming slug', bad);
  });

  await step('3 canary scan of dbos_core: the key scan and a fresh canary applicant find nothing', () => {
    const hits = scanDbosCore(adminQuery, [makeCanaryApplicant()]);
    check(hits.length === 0, 'dbos_core canary scan = 0 hits', hits.slice(0, 5));
  });
}

const CORE = `${ROOT}apps/core/dist/server.js`;
const postEvent = async (
  type: string,
  providerId: string,
  to: string,
  extra: object = {},
  signSecret = secret('resend_webhook_secret'),
) => {
  const body = JSON.stringify({ type, data: { email_id: providerId, to: [to], ...extra } });
  const id = `msg_${randomUUID()}`;
  const ts = Math.floor(Date.now() / 1000);
  const res = await fetch(`${BASE}/api/v1/webhooks/email/events`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'svix-id': id,
      'svix-timestamp': String(ts),
      'svix-signature': signSvix(signSecret, id, ts, body),
    },
    body,
  });
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
};

/** s1 (M-A1): outbox row -> dispatcher (the core's sweep) -> Mailpit -> signed DELIVERED / bounce+ over the real route -> group states, P1 ticket, canary scan. */
async function stageS1(): Promise<void> {
  const core = spawn(process.execPath, [CORE], {
    cwd: ROOT,
    env: { ...process.env, CORE_HTTP_PORT: PORT, CORE_SWEEP_INTERVAL_MS: '1000' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const tag = randomUUID().slice(0, 8);
  const canary = `canary.s1.${tag}@example.test`;
  const bounce = `bounce+${tag}@example.test`;
  const applicant = randomUUID();
  const bounceApplicant = randomUUID();
  const hash = (email: string): string =>
    createHmac('sha256', Buffer.from(secret('msg_recipient_hmac_key'), 'base64url'))
      .update(email)
      .digest('hex');
  const groups = { ok: `receipt:${randomUUID()}`, bounce: `receipt:${randomUUID()}` };
  try {
    await step('s1.1 start apps/core (dist; the 1 s sweep runs the outbox dispatcher)', async () => {
      await waitFor('core /healthz', 20_000, async () => {
        if (core.exitCode !== null) throw new StepFailed(`core exited early (code ${core.exitCode})`);
        try {
          return (await fetch(`${BASE}/healthz`)).ok ? true : undefined;
        } catch {
          return undefined;
        }
      });
    });
    await step('s1.2 seed a canary applicant and two RECEIPT-group outbox rows', () => {
      adminQuery(
        `INSERT INTO identity.applicant (id, personal_email, email_canonical_hmac, identity_anchor_hmac) VALUES ('${applicant}', '${canary}', '${hash(canary + 'x')}', '${hash(canary + 'y')}'), ('${bounceApplicant}', '${bounce}', '${hash(bounce + 'x')}', '${hash(bounce + 'y')}');
         INSERT INTO msg.delivery_group (group_key, kind) VALUES ('${groups.ok}', 'RECEIPT'), ('${groups.bounce}', 'RECEIPT');
         INSERT INTO msg.outbox (id, idempotency_key, delivery_group_key, applicant_id, recipient_role, channel, purpose, recipient_hmac, template_key, locale, payload_json, next_attempt_at)
         VALUES ('${randomUUID()}', 's1:ok:${tag}', '${groups.ok}', '${applicant}', 'APPLICANT', 'EMAIL', 'TRANSACTIONAL', '${hash(canary)}', 'msg.portal_check_reminder', 'en', '{"university_name":"Smoke University","uni_portal_url":"https://portal.example.test"}', now()),
                ('${randomUUID()}', 's1:bounce:${tag}', '${groups.bounce}', '${bounceApplicant}', 'APPLICANT', 'EMAIL', 'TRANSACTIONAL', '${hash(bounce)}', 'msg.portal_check_reminder', 'en', '{"university_name":"Smoke University","uni_portal_url":"https://portal.example.test"}', now())`,
      );
      // an APPLICANT row is mailed at the account address and the webhook matches on the HASH of the address the event names
    });
    const providerOf = (key: string): string =>
      adminQuery(`SELECT coalesce(provider_message_id, '') FROM msg.outbox WHERE idempotency_key = '${key}'`);
    await step(
      's1.3 the dispatcher sends both rows: SENT with a provider message id; the mail reaches Mailpit',
      async () => {
        const ids = await waitFor('both rows SENT', 30_000, () => {
          const a = providerOf(`s1:ok:${tag}`);
          const b = providerOf(`s1:bounce:${tag}`);
          return a !== '' && b !== '' ? [a, b] : undefined;
        });
        check(
          ids.every((i) => i.startsWith('local_')),
          'local provider ids',
          ids,
        );
        check(
          (await mailsTo(canary)).length >= 1 && (await mailsTo(bounce)).length >= 1,
          'both messages reached Mailpit',
        );
      },
    );
    await step(
      's1.4 a signed DELIVERED flips the group; a forged signature is 401 (replay dedupe is proven in t6-msg-outbox.it)',
      async () => {
        const id = providerOf(`s1:ok:${tag}`);
        const first = await postEvent('email.delivered', id, canary);
        check(first.status === 200 && first.json['outcome'] === 'APPLIED', 'DELIVERED applied', first);
        check(
          adminQuery(`SELECT status FROM msg.delivery_group WHERE group_key = '${groups.ok}'`) ===
            'DELIVERED',
          'group DELIVERED',
        );
        check(
          adminQuery(`SELECT status FROM msg.outbox WHERE idempotency_key = 's1:ok:${tag}'`) === 'DELIVERED',
          'row DELIVERED',
        );
        const forged = await postEvent('email.delivered', id, canary, {}, 'whsec_AAAA');
        check(forged.status === 401, 'forged signature is 401', forged);
      },
    );
    await step(
      's1.5 bounce+: every row of the group hard-bounces -> portal fallback and ONE open P1 EMAIL_HARD_BOUNCE ticket',
      async () => {
        const id = providerOf(`s1:bounce:${tag}`);
        const bounced = await postEvent('email.bounced', id, bounce, {
          bounce: { type: 'Permanent', subType: 'General' },
        });
        check(bounced.status === 200 && bounced.json['outcome'] === 'APPLIED', 'bounce applied', bounced);
        check(
          adminQuery(`SELECT status FROM msg.delivery_group WHERE group_key = '${groups.bounce}'`) ===
            'DELIVERY_BOUNCED_PORTAL_FALLBACK',
          'group fell back to the portal',
        );
        const tickets = adminQuery(
          `SELECT count(*) FROM ops.discrepancy_ticket WHERE category = 'EMAIL_HARD_BOUNCE' AND priority = 'P1' AND status = 'OPEN' AND dedupe_key = 'BOUNCE:${groups.bounce}'`,
        );
        check(tickets === '1', 'one open P1 ticket', tickets);
      },
    );
    await step(
      's1.6 canary scan: the outbox, the webhook ledger, the tickets and dbos_core hold no canary address',
      () => {
        for (const table of [
          'msg.outbox',
          'msg.email_webhook_event',
          'msg.delivery_group',
          'ops.discrepancy_ticket',
        ])
          check(
            adminQuery(`SELECT count(*) FROM ${table} t WHERE t::text ILIKE '%canary%'`) === '0',
            `${table} holds no canary`,
          );
        const hits = scanDbosCore(adminQuery, [makeCanaryApplicant()]);
        check(hits.length === 0, 'dbos_core canary scan = 0 hits', hits.slice(0, 5));
      },
    );
  } finally {
    core.kill();
    await sleep(300);
    adminQuery(
      `SET session_replication_role = replica; DELETE FROM msg.outbox WHERE applicant_id IN ('${applicant}', '${bounceApplicant}'); DELETE FROM msg.delivery_group WHERE group_key IN ('${groups.ok}', '${groups.bounce}');
       DELETE FROM identity.applicant WHERE id IN ('${applicant}', '${bounceApplicant}'); DELETE FROM ops.discrepancy_ticket WHERE dedupe_key = 'BOUNCE:${groups.bounce}'; DELETE FROM msg.email_suppression WHERE recipient_hmac IN ('${hash(canary)}', '${hash(bounce)}')`,
    );
  }
}

/** The stage registry: a sub-milestone appends its stage here, in order. */
const STAGES: ReadonlyArray<{ readonly id: string; readonly run: () => Promise<void> }> = [
  { id: 's0', run: stageS0 },
  { id: 's1', run: stageS1 },
];

async function main(): Promise<void> {
  for (const stage of STAGES) {
    log(`stage ${stage.id}`);
    await stage.run();
  }
  log('SMOKE T6 PASSED');
}

main().catch((error: unknown) => {
  log(`unhandled: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  log('SMOKE T6 FAILED');
  process.exitCode = 1;
});
