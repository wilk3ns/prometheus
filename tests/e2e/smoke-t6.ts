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
 *   s2 (M-A1c) a real paid order: the DELIVERED webhook stamps VÕS § 55 within the 60 s budget (measured)
 *   s2b (M-A2) @PrometheusEduBot over the real webhook: link -> text turn (scrubbed) -> media drop + #t= link -> redeem -> STOP within 60 s
 */
import { spawn } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { copySha256, copyText, renderCopy } from '@prometheus/copy';
import { signSvix } from '../../apps/core/src/modules/msg/domain/svix.js';
import { makeCanaryApplicant, scanDbosCore } from '../../packages/db/test/dbos-canary.js';
import { extractDocuments } from '../../apps/core/src/modules/apps/domain/blueprint.js';
import {
  REQUIREMENT_REGISTRY,
  REQUIREMENT_REGISTRY_VERSION,
  registryHandlingOf,
} from '../../apps/core/src/modules/vault/domain/requirement-registry.js';
import { GOLDEN_FILES, goldenPath, seedPath } from './test/support/golden.js';
import {
  BASE,
  PORT,
  ROOT,
  SEASON,
  StepFailed,
  adminQuery,
  api,
  attestations,
  check,
  completeProfile,
  confirmAndDeliverIntent,
  expectStatus,
  mailsTo,
  run,
  secret,
  setSmokeTag,
  signIn,
  sleep,
  step,
  voiceIntake,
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

const CLI = `${ROOT}apps/wiki-curator/dist/cli.js`;
const WUT = 'wut:bsc-cs-networks';
/** The VÕS § 55 receipt budget (docs/06): claim latency + the dispatcher tick (<= 2 s) + the provider, until the DELIVERED webhook stamps the order. */
const VOS55_BUDGET_MS = 60_000;

/**
 * s2 (M-A1c, TC-26 section 1): a REAL paid order. The SEND_RECEIPT obligation writes the role-keyed receipt row into the group
 * `receipt:{orderId}` and settles ENQUEUED; the dispatcher sends it; the provider fake's signed DELIVERED webhook stamps VÕS § 55 and chains
 * the DELIVERY_PROOF. The time from the acknowledged Stripe webhook to the stamp is measured against the 60 s budget [VERIFIED when this prints].
 */
async function stageS2(): Promise<void> {
  let paidAt = 0;
  await step('s2.0 seed allowlist + import the golden WUT / PoliMi nodes (idempotent)', () => {
    run(process.execPath, [CLI, 'seed', '--file', seedPath()]);
    for (const file of GOLDEN_FILES)
      run(process.execPath, [CLI, 'import-golden', '--file', goldenPath(file)]);
  });
  const core = spawn(process.execPath, [CORE], {
    cwd: ROOT,
    env: { ...process.env, CORE_HTTP_PORT: PORT, CORE_SWEEP_INTERVAL_MS: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let coreErr = '';
  core.stderr?.on('data', (d: Buffer) => {
    coreErr = (coreErr + d.toString()).slice(-4_000);
  });
  try {
    await step('s2.1 start apps/core (dist; the outbox dispatcher runs on its own 2 s timer)', () =>
      waitFor('core /healthz', 30_000, async () => {
        if (core.exitCode !== null) throw new StepFailed(`core exited early (code ${core.exitCode})`);
        try {
          return (await fetch(`${BASE}/healthz`)).ok ? true : undefined;
        } catch {
          return undefined;
        }
      }),
    );
    const student = await step(
      's2.2 adult student: sign-in, Profile Gate, voice intake -> matches',
      async () => {
        const s = await signIn('vos55', '203.0.113.60');
        expectStatus(
          await completeProfile(s, { fullNameLatin: 'Elchin Mammadov', dob: '1999-05-04' }),
          200,
          'profile',
        );
        const matches = (await voiceIntake(s, 'BACHELOR_ATTESTAT')).map((m) => String(m['program_id']));
        check(matches.includes(WUT), `${WUT} is matched`, matches);
        return { s, programs: [WUT, matches.find((p) => p !== WUT) ?? WUT] };
      },
    );
    const { s } = student;
    const orderId = await step(
      's2.3 quote -> order (waivers attested) -> stripe-fake pay -> signed webhook',
      async () => {
        const quote = expectStatus(
          await api('POST', '/api/v1/cart/quote', {
            token: s.token,
            idem: true,
            body: {
              items: [...new Set(student.programs)].map((program_id) => ({
                program_id,
                admission_season: SEASON,
              })),
            },
          }),
          201,
          'quote',
        ).body;
        const order = expectStatus(
          await api('POST', '/api/v1/orders', {
            token: s.token,
            idem: true,
            body: { quote_id: quote['quote_id'], attestations: attestations() },
            headers: { 'x-test-ip-country': 'AZ', 'cf-connecting-ip': s.ip },
          }),
          201,
          'order',
        ).body;
        const id = String(order['order_id']);
        const intent = adminQuery(`SELECT provider_payment_intent_id FROM commerce.order WHERE id = '${id}'`);
        paidAt = await confirmAndDeliverIntent(s.email, intent, `fp_smoke6_${randomUUID().slice(0, 8)}`);
        return id;
      },
    );
    await step('s2.4 the stamp lands through the DELIVERED webhook inside the 60 s budget', async () => {
      await waitFor('vos_55_email_delivered_at', VOS55_BUDGET_MS + 30_000, () =>
        adminQuery(
          `SELECT vos_55_email_delivered_at IS NOT NULL FROM commerce.order WHERE id = '${orderId}'`,
        ) === 't'
          ? true
          : undefined,
      );
      const elapsedMs = Date.now() - paidAt;
      log(
        `  VÕS § 55 stamped ${elapsedMs} ms after the acknowledged Stripe webhook (budget ${VOS55_BUDGET_MS} ms)`,
      );
      check(elapsedMs <= VOS55_BUDGET_MS, 'VÕS § 55 stamp within the 60 s budget', elapsedMs);
      const obligation = adminQuery(
        `SELECT status || '|' || reason_code FROM commerce.settlement_obligation WHERE order_id = '${orderId}' AND kind = 'SEND_RECEIPT' AND dedupe_key LIKE 'mail:vos55:%'`,
      );
      check(obligation.startsWith('SUCCEEDED|'), 'the receipt obligation settled', obligation);
      check(obligation === 'SUCCEEDED|ENQUEUED', 'it settled on ENQUEUE, not on a send', obligation);
      check(
        adminQuery(
          `SELECT status FROM msg.outbox WHERE idempotency_key = 'receipt:${orderId}:APPLICANT' AND template_key = 'receipt.vos55'`,
        ) === 'DELIVERED',
        'the role-keyed receipt row is DELIVERED',
      );
      check(
        adminQuery(`SELECT status FROM msg.delivery_group WHERE group_key = 'receipt:${orderId}'`) ===
          'DELIVERED',
        'the group receipt:{orderId} is DELIVERED',
      );
      check(
        adminQuery(
          `SELECT count(*) FROM msg.email_webhook_event e JOIN msg.outbox o ON o.id = e.outbox_id WHERE o.order_id = '${orderId}' AND e.event_type = 'DELIVERED'`,
        ) === '1',
        'exactly one DELIVERED event in the ledger drove the stamp',
      );
      check(
        adminQuery(
          `SELECT count(*) FROM compliance.checkout_attestation_log WHERE order_id = '${orderId}' AND kind = 'DELIVERY_PROOF' AND vos_55_email_delivered_at IS NOT NULL`,
        ) === '1',
        'exactly one chained DELIVERY_PROOF',
      );
      check((await mailsTo(s.email)).length >= 1, 'the receipt reached Mailpit');
    });
  } catch (error) {
    if (coreErr !== '') log(`core stderr tail: ${coreErr.slice(-1_500)}`);
    throw error;
  } finally {
    core.kill();
    await sleep(300);
  }
}

/** The STOP budget (docs/06, ENG-T6 section 4): marketing consent revoked across channels, measured from the webhook POST to the acknowledged reply. */
const STOP_BUDGET_MS = 60_000;

/**
 * s2b (M-A2, TC-19 section 6 exit gate): @PrometheusEduBot against the REAL core process (dist) and the recording Telegram fake. A signed-in
 * student mints the link, `/start <token>` binds the chat (welcome + AI disclosure), a text with a card number and a FIN is stored scrubbed,
 * a photo is dropped (deleted, nothing stored) and answered with a #t= fragment link that the student redeems once, and STOP revokes every
 * marketing consent inside the 60 s budget. Every Telegram call is read back from `GET /api/v1/dev/telegram/sent`.
 */
async function stageS2b(): Promise<void> {
  const core = spawn(process.execPath, [CORE], {
    cwd: ROOT,
    env: { ...process.env, CORE_HTTP_PORT: PORT, CORE_SWEEP_INTERVAL_MS: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let coreErr = '';
  core.stderr?.on('data', (d: Buffer) => {
    coreErr = (coreErr + d.toString()).slice(-4_000);
  });
  const webhookSecret = secret('telegram_webhook_secret').trim();
  const chat = 2_000_000_000 + Math.floor(Math.random() * 900_000_000);
  let updateId = Date.now() % 1_000_000_000;
  const send = async (extra: Record<string, unknown>) => {
    updateId += 1;
    const res = await fetch(`${BASE}/api/v1/webhooks/telegram`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-telegram-bot-api-secret-token': webhookSecret,
        connection: 'close',
      },
      body: JSON.stringify({
        update_id: updateId,
        message: {
          message_id: updateId % 1_000_000,
          date: Math.floor(Date.now() / 1000),
          from: { id: chat, is_bot: false, language_code: 'en' },
          chat: { id: chat, type: 'private' },
          ...extra,
        },
      }),
    });
    return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };
  interface Sent {
    messages: Array<{ chatId: string; text: string }>;
    deleted: Array<{ chatId: string; messageId: number }>;
  }
  const sent = async (): Promise<{ messages: string[]; deleted: number }> => {
    const res = await api('GET', '/api/v1/dev/telegram/sent');
    const log = res.body as unknown as Sent;
    const mine = log.messages.filter((m) => m.chatId === String(chat));
    return {
      messages: mine.map((m) => m.text),
      deleted: log.deleted.filter((d) => d.chatId === String(chat)).length,
    };
  };
  const sha = (value: string): string => createHash('sha256').update(value).digest('hex');
  let applicantId = '';
  try {
    await step('s2b.1 start apps/core (dist)', () =>
      waitFor('core /healthz', 30_000, async () => {
        if (core.exitCode !== null) throw new StepFailed(`core exited early (code ${core.exitCode})`);
        try {
          return (await fetch(`${BASE}/healthz`)).ok ? true : undefined;
        } catch {
          return undefined;
        }
      }),
    );
    const s = await step(
      's2b.2 student: sign-in, Profile Gate, marketing consents granted on Telegram, WhatsApp and e-mail',
      async () => {
        const student = await signIn('tg', '203.0.113.71');
        expectStatus(
          await completeProfile(student, { fullNameLatin: 'Elchin Mammadov', dob: '1999-05-04' }),
          200,
          'profile',
        );
        expectStatus(
          await api('PUT', '/api/v1/account/consents', {
            token: student.token,
            body: {
              locale: 'en',
              consents: (['telegram', 'whatsapp', 'email'] as const).map((c) => ({
                kind: `MARKETING_${c.toUpperCase()}`,
                granted: true,
                copy_key: `auth.consent.marketing_${c}`,
                copy_sha256: copySha256(
                  'en',
                  `auth.consent.marketing_${c}` as 'auth.consent.marketing_email',
                ),
              })),
            },
          }),
          200,
          'consents',
        );
        applicantId = student.applicantId;
        return student;
      },
    );
    await step(
      's2b.3 a forged secret token is 401; /start <token> links the chat and delivers welcome + AI disclosure verbatim',
      async () => {
        const forged = await fetch(`${BASE}/api/v1/webhooks/telegram`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-telegram-bot-api-secret-token': 'forged',
            connection: 'close',
          },
          body: '{}',
        });
        check(forged.status === 401, 'forged secret token is 401', forged.status);
        const minted = expectStatus(
          await api('POST', '/api/v1/account/telegram-link', { token: s.token, idem: true }),
          201,
          'telegram-link',
        ).body;
        const token = new URL(String(minted['deep_link'])).searchParams.get('start') ?? '';
        const res = await send({ text: `/start ${token}` });
        check(res.status === 200 && res.json['outcome'] === 'PROCESSED', '/start processed', res);
        const log = await sent();
        check(
          log.messages.length === 2 &&
            log.messages[0] ===
              renderCopy('en', 'msg.welcome', { first_name: 'Elchin' }, { escape: 'none' }) &&
            log.messages[1] === copyText('en', 'msg.counselor_ai_disclosure'),
          'welcome then AI disclosure, verbatim',
          log.messages,
        );
        check(
          adminQuery(`SELECT telegram_chat_id FROM identity.applicant WHERE id = '${applicantId}'`) ===
            String(chat),
          'chat bound',
        );
      },
    );
    await step(
      's2b.4 text turn (stub): the card number and the FIN are scrubbed BEFORE the database; the stub says nothing',
      async () => {
        const before = (await sent()).messages.length;
        const res = await send({
          text: 'my card 4111 1111 1111 1111 and fin 5ARXXK7: when is the WUT deadline?',
        });
        check(res.status === 200, 'text turn accepted', res);
        check(
          adminQuery(
            `SELECT content_scrubbed FROM msg.conversation_message WHERE applicant_id = '${applicantId}'`,
          ) === 'my card [CARD] and fin [FIN]: when is the WUT deadline?',
          'the stored message is the scrubbed one',
        );
        check((await sent()).messages.length === before, 'the M-A2 counselor stub sends nothing');
      },
    );
    await step(
      's2b.5 media drop: a photo with a caption is deleted, nothing is stored, the reply carries a #t= link; the student redeems it once (then 410)',
      async () => {
        const before = await sent();
        const res = await send({
          photo: [{ file_id: 'AgACsmoke', file_unique_id: 'u', width: 1, height: 1 }],
          caption: 'smoke passport page',
        });
        check(res.status === 200 && res.json['outcome'] === 'PROCESSED', 'media processed', res);
        const after = await sent();
        check(after.deleted === before.deleted + 1, 'the message was deleted (best effort)', after);
        const reply = after.messages.at(-1) ?? '';
        const link = /(https?:\/\/\S+)/.exec(reply)?.[1] ?? '';
        const token = new URL(link).hash.replace(/^#t=/, '');
        check(
          /^[A-Za-z0-9_-]{43}$/.test(token) && new URL(link).search === '',
          'a #t= FRAGMENT link, 256-bit token',
          link,
        );
        check(
          reply === renderCopy('en', 'msg.telegram_media_blocked', { upload_url: link }, { escape: 'none' }),
          'msg.telegram_media_blocked verbatim',
        );
        for (const table of [
          'msg.conversation_message',
          'msg.telegram_update_dedupe',
          'msg.vault_upload_deeplink',
        ])
          check(
            adminQuery(
              `SELECT count(*) FROM ${table} t WHERE t::text ILIKE '%smoke passport%' OR t::text LIKE '%AgACsmoke%'`,
            ) === '0',
            `${table} holds no caption or file id`,
          );
        check(
          adminQuery(
            `SELECT count(*) FROM msg.vault_upload_deeplink WHERE token_hash = '${sha(token)}' AND applicant_id = '${applicantId}' AND consumed_at IS NULL`,
          ) === '1',
          'the link row holds only the token hash',
        );
        const first = await api('POST', '/api/v1/vault/upload-links/redeem', {
          token: s.token,
          body: { token },
        });
        check(first.status === 200 && first.body['route'] === 'VAULT_UPLOAD', 'redeemed once', first);
        check(
          (await api('POST', '/api/v1/vault/upload-links/redeem', { token: s.token, body: { token } }))
            .status === 410,
          'a spent link is 410',
        );
      },
    );
    await step(
      's2b.6 STOP revokes marketing consent on every channel inside the 60 s budget and is acknowledged',
      async () => {
        const started = Date.now();
        const res = await send({ text: 'STOP' });
        const reply = (await sent()).messages.at(-1);
        const elapsedMs = Date.now() - started;
        check(res.status === 200, 'STOP accepted', res);
        check(
          reply === copyText('en', 'msg.marketing_unsubscribed'),
          'msg.marketing_unsubscribed verbatim',
          reply,
        );
        for (const c of ['TELEGRAM', 'WHATSAPP', 'EMAIL'])
          check(
            adminQuery(
              `SELECT granted FROM identity.consent_record WHERE applicant_id = '${applicantId}' AND consent_kind = 'MARKETING_${c}' ORDER BY created_at DESC, id DESC LIMIT 1`,
            ) === 'f',
            `MARKETING_${c} withdrawn`,
          );
        log(`  STOP -> consents withdrawn and acknowledged in ${elapsedMs} ms (budget ${STOP_BUDGET_MS} ms)`);
        check(elapsedMs <= STOP_BUDGET_MS, 'STOP inside the 60 s budget', elapsedMs);
      },
    );
    await step(
      's2b.7 canary scan: dbos_core holds nothing of the chat, and msg.* holds no raw card number or FIN',
      () => {
        for (const piece of ['4111 1111', '5ARXXK7'])
          for (const table of ['msg.conversation_message', 'msg.conversation_thread', 'msg.outbox'])
            check(
              adminQuery(`SELECT count(*) FROM ${table} t WHERE t::text LIKE '%${piece}%'`) === '0',
              `${table} holds no ${piece}`,
            );
        const hits = scanDbosCore(adminQuery, [makeCanaryApplicant()]);
        check(hits.length === 0, 'dbos_core canary scan = 0 hits', hits.slice(0, 5));
      },
    );
  } catch (error) {
    if (coreErr !== '') log(`core stderr tail: ${coreErr.slice(-1_500)}`);
    throw error;
  } finally {
    core.kill();
    await sleep(300);
    if (applicantId !== '')
      adminQuery(
        `SET session_replication_role = replica; DELETE FROM msg.outbox WHERE applicant_id = '${applicantId}'; DELETE FROM identity.applicant WHERE id = '${applicantId}'`,
      );
  }
}

/** The stage registry: a sub-milestone appends its stage here, in order. */
const STAGES: ReadonlyArray<{ readonly id: string; readonly run: () => Promise<void> }> = [
  { id: 's0', run: stageS0 },
  { id: 's1', run: stageS1 },
  { id: 's2', run: stageS2 },
  { id: 's2b', run: stageS2b },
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
