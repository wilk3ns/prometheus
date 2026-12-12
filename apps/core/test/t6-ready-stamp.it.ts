import { consentLedger } from '../src/composition/msg.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { adminSql } from '@prometheus/db/testing';
import {
  KyselyNoticeOutbox,
  NoticeSender,
  type NoticeOutbox,
  type NoticeSource,
} from '../src/modules/apps/index.js';
import {
  AesGcmSealing,
  HmacRecipientHasher,
  KyselyOutboxStore,
  OutboxEnqueuer,
  TemplateRegistry,
} from '../src/modules/msg/index.js';
import { toUuid } from '../src/durable/durable-types.js';
import { durableKey } from '../src/durable/keys.js';
import { openHarness, type Harness } from './support/core-it.js';

/**
 * [T6-M-A1b][TC-18 6.5, TC-20 M-12] the READY notice is stamped and enqueued in ONE transaction: 10 concurrent completions of the same
 * application produce exactly one outbox row and one `ready_notified_at`. CONTROL: without the stamp (and with distinct keys) the same 10
 * completions produce 10 notices.
 */
describe('[T6-M-A1b] READY stamp with the outbox', () => {
  let h: Harness;
  const ids = createUuidV7Generator(systemClock);
  const applicant = randomUUID();
  const application = randomUUID();
  const email = `ready.${randomUUID().slice(0, 8)}@example.test`;

  beforeAll(async () => {
    h = await openHarness();
    adminSql(
      `INSERT INTO identity.applicant (id, personal_email, email_canonical_hmac, identity_anchor_hmac)
         VALUES ('${applicant}', '${email}', '${'a'.repeat(63)}1', '${'b'.repeat(63)}1');
       SET session_replication_role = replica;
       INSERT INTO apps.application (id, applicant_id, order_id, order_item_id, program_id, program_season_spec_id, admission_season)
         VALUES ('${application}', '${applicant}', '${randomUUID()}', '${randomUUID()}', 'p', '${randomUUID()}', 's')`,
    );
  });
  afterAll(async () => {
    adminSql(
      `SET session_replication_role = replica; DELETE FROM msg.outbox WHERE applicant_id = '${applicant}'; DELETE FROM apps.application WHERE id = '${application}'; DELETE FROM identity.applicant WHERE id = '${applicant}'`,
    );
    await h?.close();
  });

  const source: NoticeSource = {
    checklistReady: () => Promise.resolve(null),
    scenarioA: () => Promise.resolve(null),
    docIssue: () => Promise.resolve(null),
    vaultPurge: () => Promise.resolve(null),
    application: () =>
      Promise.resolve({
        applicantId: applicant,
        recipient: { email, language: 'en' as const },
        universityName: 'Uni',
        portalUrl: null,
        portalCheckWanted: false,
        status: 'SUBMITTED',
        officialDeadlineAt: null,
        missingMandatory: 0,
      }),
  };
  const enqueuer = (): OutboxEnqueuer =>
    new OutboxEnqueuer({
      store: new KyselyOutboxStore(h.runtime.db, ids, consentLedger(ids)),
      templates: new TemplateRegistry(),
      hasher: new HmacRecipientHasher(randomBytes(32)),
      sealing: new AesGcmSealing(new Map([[1, randomBytes(32)]]), 1),
      ids,
    });
  const rows = (): number =>
    Number(adminSql(`SELECT count(*) FROM msg.outbox WHERE application_id = '${application}'`));
  const completions = (outbox: NoticeOutbox, distinctKeys: boolean) =>
    Promise.all(
      Array.from({ length: 10 }, () =>
        new NoticeSender(source, outbox, 'https://app.example.test').send({
          kind: 'READY_TO_SUBMIT',
          dedupeKey: distinctKeys
            ? durableKey('notice:ready', toUuid(randomUUID()))
            : durableKey('notice:ready', toUuid(application)),
          applicationId: toUuid(application),
        }),
      ),
    );

  it('10 concurrent completions with DISTINCT keys: exactly one notice, one stamp (the CAS, not the idempotency key, decides)', async () => {
    const e = enqueuer();
    const real = new KyselyNoticeOutbox(h.runtime.db, (tx, req) => e.enqueueIn(tx, req));
    await completions(real, true);
    expect(rows()).toBe(1);
    expect(
      adminSql(`SELECT ready_notified_at IS NOT NULL FROM apps.application WHERE id = '${application}'`),
    ).toBe('t');
  });

  it('CONTROL: no stamp and distinct keys -> 10 notices', async () => {
    adminSql(`DELETE FROM msg.outbox WHERE application_id = '${application}'`);
    const e = enqueuer();
    const noStamp: NoticeOutbox = {
      enqueue: (req) => new KyselyNoticeOutbox(h.runtime.db, (tx, r) => e.enqueueIn(tx, r)).enqueue(req),
    };
    await completions(noStamp, true);
    expect(rows()).toBe(10);
  });
});
