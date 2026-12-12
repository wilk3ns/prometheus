import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asTxScope, runTx } from '@prometheus/db';
import { adminSql } from '@prometheus/db/testing';
import { call, completedAccount, openHarness, type Harness } from './support/core-it.js';

/**
 * [T6-M-A1c][TC-26 section 1][U-2] the erasure orchestrator calls `msg.purgeRecipientsIn` inside the erasure transaction: a sealed GUARDIAN
 * address of a waiting receipt row never outlives the account, and the receipt group is settled (the rows then go with the account's cascade).
 */
describe('[T6-M-A1c] account erasure purges the e-mail outbox recipients', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await openHarness({ MAIL_FAKE_EVENTS: 'off' });
  });
  afterAll(async () => {
    await h?.close();
  });

  const waitingReceipt = async (applicantId: string, orderId: string, email: string) => {
    await runTx(h.runtime.db, 'DEFAULT', (trx) =>
      h.runtime.msg.receiptOutbox.enqueueIn(asTxScope(trx), {
        idempotencyKey: `receipt:${orderId}:GUARDIAN`,
        applicantId,
        orderId,
        group: { key: `receipt:${orderId}` },
        recipient: { role: 'GUARDIAN', email },
        templateKey: 'receipt.vos55',
        locale: 'en',
        payload: { src_sha256: '0'.repeat(64) },
      }),
    );
  };

  it('DELETE /account: the waiting GUARDIAN row is purged first (its group is settled as portal fallback); another applicant keeps their row (control)', async () => {
    const gone = await completedAccount(h, 'erase-purge');
    const stays = await completedAccount(h, 'erase-keep');
    const orderA = randomUUID();
    const orderB = randomUUID();
    await waitingReceipt(gone.applicantId, orderA, 'guardian-a@example.test');
    await waitingReceipt(stays.applicantId, orderB, 'guardian-b@example.test');
    expect(adminSql(`SELECT status FROM msg.delivery_group WHERE group_key = 'receipt:${orderA}'`)).toBe(
      'PENDING',
    );

    const res = await call(h, 'DELETE', '/api/v1/account', {
      token: gone.accessToken,
      body: { confirm: true },
    });
    expect(res.status).toBe(204);

    expect(adminSql(`SELECT count(*) FROM msg.outbox WHERE order_id = '${orderA}'`)).toBe('0');
    expect(adminSql(`SELECT status FROM msg.delivery_group WHERE group_key = 'receipt:${orderA}'`)).toBe(
      'DELIVERY_BOUNCED_PORTAL_FALLBACK',
    );
    // CONTROL: the other account's group and sealed row are untouched
    expect(adminSql(`SELECT status FROM msg.delivery_group WHERE group_key = 'receipt:${orderB}'`)).toBe(
      'PENDING',
    );
    expect(
      adminSql(
        `SELECT status || '|' || (recipient_override_ciphertext IS NOT NULL) FROM msg.outbox WHERE order_id = '${orderB}'`,
      ),
    ).toBe('QUEUED|true');
    adminSql(`DELETE FROM msg.outbox WHERE order_id = '${orderB}'`);
  });
});
