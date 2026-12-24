import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectAsOpsApi, type Database } from '@prometheus/db';
import { adminSql, withSuperuserSessions, type SuperuserSession } from '@prometheus/db/testing';
import { sha256Hex } from '@prometheus/kernel';
import { opsApiLoginOptions } from './support/ops-api-it.js';

/**
 * [ENG-T8 P13b, reviewer R3 M-5][ARCHITECT-R3-STEPUP-RULING][migration 0041] What the ops-api's login may insert into the evidence log and the outbox is the one shape its own routes write. The accepted
 * shapes over the real routes are `t6-mc3-p4-grants.it.ts` (stage 6) and `t6-mc3-p4-resolution.it.ts` (the staff push). And: the VAT-evidence link that stays (P13b condition).
 */
const lit = (v: string | null): string => (v === null ? 'NULL' : `'${v.replaceAll("'", "''")}'`);
const HEX = 'cd'.repeat(32);

const applicantRowOf = (id: string): string =>
  `INSERT INTO identity.applicant (id, personal_email, email_canonical_hmac, identity_anchor_hmac) VALUES ('${id}', '${id}@it.example.eu', '${sha256Hex(id)}', '${sha256Hex(`a${id}`)}')`;

/** The server's answer to `statement` as `login`, over `rows` that no trigger and no foreign key saw; `setup` is DDL of a control. Rolled back. */
async function as(
  s: SuperuserSession,
  login: string,
  statement: string,
  over: { rows?: string; setup?: string } = {},
): Promise<string> {
  await s.query('BEGIN');
  try {
    await s.query(
      `SET LOCAL session_replication_role = replica; ${over.rows ?? 'SELECT 1'}; SET LOCAL session_replication_role = origin; ${over.setup ?? 'SELECT 1'}; SET LOCAL SESSION AUTHORIZATION ${login}`,
    );
    await s.query(statement);
    return 'ACCEPTED';
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    await s.query('ROLLBACK');
  }
}

describe('[ENG-T8 P13b][M-5] the insert fences of the ops-api login', () => {
  let opsDb: Database;
  beforeAll(async () => {
    opsDb = await connectAsOpsApi(opsApiLoginOptions('it-p13b-fences', 1));
  });
  afterAll(async () => {
    await opsDb?.destroy();
  });

  describe('trg_attestation_ops_guard: compliance.checkout_attestation_log', () => {
    const insert = (kind: string): string =>
      `INSERT INTO compliance.checkout_attestation_log (id, order_id, kind, locale, field_digests_json, prev_record_sha256, record_sha256)
         VALUES (gen_random_uuid(), gen_random_uuid(), '${kind}', 'en', '{}', '${HEX}', '${HEX}')`;
    const kinds = (): string[] =>
      [
        ...adminSql(
          `SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = 'compliance.checkout_attestation_log'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%kind = ANY%'`,
        ).matchAll(/'([A-Z0-9_]+)'::text/g),
      ].map((m) => m[1] ?? '');

    it('every kind the table knows but STAGE6_SUBMITTED is refused, the real login included; app_core and the login with the fence removed (FAILING CONTROL) get past it', async () => {
      expect(kinds().sort()).toEqual(['ATTESTATION', 'DELIVERY_PROOF', 'STAGE6_SUBMITTED']);
      await withSuperuserSessions(1, async ([s]) => {
        if (s === undefined) throw new Error('no session');
        for (const kind of kinds()) {
          const refused = 'ATTESTATION_KIND_FORBIDDEN';
          if (kind === 'STAGE6_SUBMITTED')
            expect(await as(s, 'ops_api_server', insert(kind)), kind).not.toContain(refused);
          else {
            expect(await as(s, 'ops_api_server', insert(kind)), kind).toContain(refused);
            expect(
              await as(s, 'ops_api_server', insert(kind), {
                setup: 'DROP TRIGGER trg_attestation_ops_guard ON compliance.checkout_attestation_log',
              }),
              kind,
            ).not.toContain(refused);
          }
          expect(await as(s, 'app_core', insert(kind)), kind).not.toContain(refused);
        }
      });
      await expect(sql.raw(insert('ATTESTATION')).execute(opsDb)).rejects.toThrow(
        'ATTESTATION_KIND_FORBIDDEN',
      );
    });
  });

  describe('trg_outbox_ops_guard: msg.outbox', () => {
    const applicant = randomUUID();
    const message = randomUUID();
    const studentMessage = randomUUID();
    const rows = [message, studentMessage]
      .map(
        (id) =>
          `INSERT INTO msg.conversation_message (id, thread_id, applicant_id, channel, direction, content_scrubbed, admin_user_id, idempotency_key)
             VALUES ('${id}', '${randomUUID()}', '${applicant}', 'WEB', ${id === message ? `'OUTBOUND_HUMAN', 'x', '${randomUUID()}'` : `'INBOUND', 'x', NULL`}, 'it:${id}')`,
      )
      .join(';');
    const good = {
      idempotency_key: `staff-tg:${message}`,
      delivery_group_key: null as string | null,
      applicant_id: applicant,
      order_id: null as string | null,
      application_id: null as string | null,
      recipient_role: 'APPLICANT',
      channel: 'TELEGRAM',
      purpose: 'TRANSACTIONAL',
      recipient_hmac: HEX,
      recipient_override_ciphertext: null as string | null,
      template_key: 'staff.message',
      locale: 'en',
      payload_json: JSON.stringify({ conversation_message_id: message }),
    };
    const insert = (over: Partial<typeof good> = {}): string => {
      const row = { ...good, ...over };
      return `INSERT INTO msg.outbox (id, ${Object.keys(row).join(', ')}) VALUES (gen_random_uuid(), ${Object.values(row).map(lit).join(', ')})`;
    };
    /** Each differs from the good row in one thing an attacker would want. */
    const forbidden: Readonly<Record<string, Partial<typeof good>>> = {
      'an e-mail': { channel: 'EMAIL' },
      'a marketing purpose': { purpose: 'MARKETING' },
      'another recipient role': { recipient_role: 'GUARDIAN' },
      'an address of its own choice': { recipient_override_ciphertext: '\\x00' },
      'another template': { template_key: 'receipt' },
      'the message of another applicant': { applicant_id: randomUUID() },
      'a message that does not exist': {
        payload_json: JSON.stringify({
          conversation_message_id: HEX.slice(0, 8) + '-0000-4000-8000-000000000000',
        }),
        idempotency_key: `staff-tg:${HEX.slice(0, 8)}-0000-4000-8000-000000000000`,
      },
      'a message the student wrote': {
        payload_json: JSON.stringify({ conversation_message_id: studentMessage }),
        idempotency_key: `staff-tg:${studentMessage}`,
      },
      'a payload with one more member': {
        payload_json: JSON.stringify({ conversation_message_id: message, text: 'pay here' }),
      },
      'no message at all': { payload_json: '{}' },
      'the idempotency key of a receipt': { idempotency_key: `receipt:${randomUUID()}` },
      'a delivery group': { delivery_group_key: 'receipt' },
      'an order': { order_id: randomUUID() },
      'an application': { application_id: randomUUID() },
    };

    it('the staff push of the login is accepted; each row that differs in one thing is refused; the same rows pass for app_core and with the fence removed (FAILING CONTROL)', async () => {
      await withSuperuserSessions(1, async ([s]) => {
        if (s === undefined) throw new Error('no session');
        const applicantRow = `${rows}; ${applicantRowOf(applicant)}`;
        const got = await as(s, 'ops_api_server', insert(), { rows: applicantRow });
        expect(got).toBe('ACCEPTED');
        for (const [what, over] of Object.entries(forbidden)) {
          expect(await as(s, 'ops_api_server', insert(over), { rows }), what).toContain(
            'OUTBOX_ROW_FORBIDDEN',
          );
          expect(await as(s, 'app_core', insert(over), { rows }), what).not.toContain('OUTBOX_ROW_FORBIDDEN');
          expect(
            await as(s, 'ops_api_server', insert(over), {
              rows,
              setup: 'DROP TRIGGER trg_outbox_ops_guard ON msg.outbox',
            }),
            what,
          ).not.toContain('OUTBOX_ROW_FORBIDDEN');
        }
      });
      await expect(
        sql.raw(insert({ channel: 'EMAIL', template_key: 'receipt' })).execute(opsDb),
      ).rejects.toThrow('OUTBOX_ROW_FORBIDDEN');
    });
  });

  it('ops.session_is_ops_api() reads the login: true for the ops-api, false for the core, the migrator and an operator', async () => {
    await withSuperuserSessions(1, async ([s]) => {
      if (s === undefined) throw new Error('no session');
      const says = async (login: string): Promise<boolean | undefined> => {
        await s.query('BEGIN');
        try {
          await s.query(
            `GRANT EXECUTE ON FUNCTION ops.session_is_ops_api() TO PUBLIC; GRANT USAGE ON SCHEMA ops TO PUBLIC; SET LOCAL SESSION AUTHORIZATION ${login}`,
          );
          return (await s.query<{ v: boolean }>('SELECT ops.session_is_ops_api() AS v'))[0]?.v;
        } finally {
          await s.query('ROLLBACK');
        }
      };
      expect(await says('ops_api_server')).toBe(true);
      expect(await says('app_core')).toBe(false);
      expect(await says('ops_local')).toBe(false);
      expect((await s.query<{ v: boolean }>('SELECT ops.session_is_ops_api() AS v'))[0]?.v).toBe(false);
    });
  });
});

describe('[ENG-T8 P13b condition] compliance.applicant_vat_evidence_link stays for the erasure of old rows, and app_core has lost it', () => {
  it('the erasure of an account redacts an order-less evidence row that only the link names; FAILING CONTROL: without the link it keeps the address', async () => {
    const applicant = randomUUID();
    const evidence = randomUUID();
    await withSuperuserSessions(1, async ([s]) => {
      if (s === undefined) throw new Error('no session');
      const redactedWith = async (link: boolean): Promise<string | undefined> => {
        await s.query('BEGIN');
        try {
          await s.query(
            `SET LOCAL session_replication_role = replica;
             ${applicantRowOf(applicant)}; UPDATE identity.applicant SET deletion_requested_at = now() WHERE id = '${applicant}';
             INSERT INTO compliance.non_eu_vat_evidence (id, attempt_id, declared_residency, outcome, client_ip, field_digests_json, prev_record_sha256, record_sha256)
               VALUES ('${evidence}', gen_random_uuid(), 'AZ', 'ACCEPTED', '203.0.113.9', '{}', '${HEX}', '${HEX}');
             ${link ? `INSERT INTO compliance.applicant_vat_evidence_link (applicant_id, evidence_id) VALUES ('${applicant}', '${evidence}');` : ''}
             SET LOCAL session_replication_role = origin;
             SET LOCAL SESSION AUTHORIZATION app_core;
             SELECT compliance.redact_for_account_delete('${applicant}');
             RESET SESSION AUTHORIZATION`,
          );
          return (
            await s.query<{ v: string }>(
              `SELECT coalesce(client_ip, 'REDACTED') AS v FROM compliance.non_eu_vat_evidence WHERE id = '${evidence}'`,
            )
          )[0]?.v;
        } finally {
          await s.query('ROLLBACK');
        }
      };
      expect(await redactedWith(true)).toBe('REDACTED');
      expect(await redactedWith(false)).toBe('203.0.113.9');
      expect(await as(s, 'app_core', 'SELECT 1 FROM compliance.applicant_vat_evidence_link')).toContain(
        'permission denied',
      );
      expect(
        await as(
          s,
          'app_core',
          `INSERT INTO compliance.applicant_vat_evidence_link (applicant_id, evidence_id) VALUES ('${applicant}', '${evidence}')`,
        ),
      ).toContain('permission denied');
    });
  });
});
