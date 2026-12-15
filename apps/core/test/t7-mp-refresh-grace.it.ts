import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { createUuidV7Generator } from '@prometheus/kernel';
import { KyselyIdentityStore, sha256Hex } from '../src/modules/identity/index.js';
import { call, openHarness, signInOidc, uniqueEmail, type Harness } from './support/core-it.js';

/**
 * [T7 M-P][ADR-S-T7-24][guardrail: refresh rotation with reuse detection, ENG-T7 H-1 residual] the narrow single-use grace of a rotated refresh
 * token, on real Postgres: 9 s passes, 11 s revokes, client mismatch / second grace / a superseded head / two concurrent presentations are reuses,
 * and the CONTROL with the grace disabled shows the same 9 s case revoking (so the pass is the grace and nothing else).
 */
describe('[T7-M-P][ADR-24] refresh grace', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await openHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  const UA = 'Mozilla/5.0 (Windows NT 10.0) Chrome/130';
  const refresh = (token: string, ip: string, ua: string = UA) =>
    call(h, 'POST', '/api/v1/auth/refresh', {
      body: { refresh_token: token },
      ip,
      headers: { 'user-agent': ua },
    });
  const ageReplacement = (token: string, seconds: number) =>
    sql`UPDATE identity.auth_session SET replaced_at = now() - make_interval(secs => ${seconds}) WHERE refresh_token_sha256 = ${sha256Hex(token)}`.execute(
      h.runtime.db,
    );
  const familyLive = async (applicantId: string): Promise<number> => {
    const { rows } = await sql<{ n: string }>`
      SELECT count(*) AS n FROM identity.auth_session WHERE applicant_id = ${applicantId}::uuid AND revoked_at IS NULL`.execute(
      h.runtime.db,
    );
    return Number(rows[0]?.n);
  };
  /** Sign in, then rotate once from `ip` / `UA` (what a reload that lost the response leaves behind): returns the spent token and its replacement. */
  async function rotatedOnce(ip: string) {
    const s = await signInOidc(h, 'GOOGLE', `rg-${randomUUID()}`, uniqueEmail('rg'));
    const first = await refresh(s.refreshToken, ip);
    expect(first.status).toBe(200);
    return { s, spent: s.refreshToken, head: String(first.body['refresh_token']) };
  }

  it('9 s after its replacement the spent token rotates once more: a new head, the old head superseded, the family alive', async () => {
    const ip = `10.20.${Math.floor(Math.random() * 200)}.7`;
    const { s, spent, head } = await rotatedOnce(ip);
    await ageReplacement(spent, 9);
    const probe = await call(h, 'GET', '/api/v1/auth/session', {
      headers: { 'x-refresh-token': spent, 'user-agent': UA },
      ip,
    });
    expect(probe.body['signed_in'], 'the boot probe treats a grace-eligible token as live').toBe(true);
    const before = Number(
      await h.runtime.adapters.counter.get(
        `auth:refresh:grace_used:${new Date().toISOString().slice(0, 10).replaceAll('-', '')}`,
      ),
    );
    const again = await refresh(spent, ip);
    expect(again.status).toBe(200);
    const next = String(again.body['refresh_token']);
    expect(next).not.toBe(head);
    const rows = await sql<{ token: string; revoked: boolean; reason: string | null; grace: boolean }>`
      SELECT refresh_token_sha256 AS token, revoked_at IS NOT NULL AS revoked, revoke_reason AS reason, grace_used_at IS NOT NULL AS grace
        FROM identity.auth_session WHERE applicant_id = ${s.applicantId}::uuid`.execute(h.runtime.db);
    const by = (t: string) => rows.rows.find((r) => r.token === sha256Hex(t));
    expect(by(spent)).toMatchObject({ revoked: false, grace: true });
    expect(by(head)).toMatchObject({ revoked: true, reason: 'GRACE_SUPERSEDED' });
    expect(by(next)).toMatchObject({ revoked: false, grace: false });
    expect(await familyLive(s.applicantId)).toBe(2); // the spent predecessor and the new head: nothing was revoked by reuse
    expect((await refresh(next, ip)).status, 'the new head rotates normally').toBe(200);
    const counted = Number(
      await h.runtime.adapters.counter.get(
        `auth:refresh:grace_used:${new Date().toISOString().slice(0, 10).replaceAll('-', '')}`,
      ),
    );
    expect(counted).toBe(before + 1);
  });

  it('11 s after its replacement the spent token is a reuse: 401 and the whole family is revoked', async () => {
    const ip = `10.21.${Math.floor(Math.random() * 200)}.7`;
    const { s, spent, head } = await rotatedOnce(ip);
    await ageReplacement(spent, 11);
    const probe = await call(h, 'GET', '/api/v1/auth/session', {
      headers: { 'x-refresh-token': spent, 'user-agent': UA },
      ip,
    });
    expect(probe.body['signed_in']).toBe(false);
    expect((await refresh(spent, ip)).status).toBe(401);
    expect(await familyLive(s.applicantId)).toBe(0);
    expect((await refresh(head, ip)).status, 'the head died with the family').toBe(401);
  });

  it('a different user agent or client address inside the window is a reuse', async () => {
    const ip = `10.22.${Math.floor(Math.random() * 200)}.7`;
    const ua = await rotatedOnce(ip);
    expect((await refresh(ua.spent, ip, 'Mozilla/5.0 (X11; Linux) Firefox/130')).status).toBe(401);
    expect(await familyLive(ua.s.applicantId)).toBe(0);
    const addr = await rotatedOnce(ip);
    expect((await refresh(addr.spent, `10.23.${Math.floor(Math.random() * 200)}.9`)).status).toBe(401);
    expect(await familyLive(addr.s.applicantId)).toBe(0);
  });

  it('a second grace of the same predecessor is a reuse (the first one superseded the head it would now replace)', async () => {
    const ip = `10.24.${Math.floor(Math.random() * 200)}.7`;
    const { s, spent } = await rotatedOnce(ip);
    const first = await refresh(spent, ip);
    expect(first.status).toBe(200);
    expect((await refresh(spent, ip)).status).toBe(401);
    expect(await familyLive(s.applicantId)).toBe(0);
  });

  it('the head a grace superseded is dead: presenting it later revokes the family', async () => {
    const ip = `10.25.${Math.floor(Math.random() * 200)}.7`;
    const { s, spent, head } = await rotatedOnce(ip);
    const graced = await refresh(spent, ip);
    expect(graced.status).toBe(200);
    const next = String(graced.body['refresh_token']);
    expect((await refresh(head, ip)).status).toBe(401);
    expect(await familyLive(s.applicantId)).toBe(0);
    expect((await refresh(next, ip)).status, 'the newest head died with the family').toBe(401);
  });

  it('two concurrent graces of one predecessor: exactly one rotation succeeds, the other is a reuse', async () => {
    const ip = `10.26.${Math.floor(Math.random() * 200)}.7`;
    const { spent } = await rotatedOnce(ip);
    const [a, b] = await Promise.all([refresh(spent, ip), refresh(spent, ip)]);
    expect([a.status, b.status].sort()).toEqual([200, 401]);
  });

  it('a token that was revoked (logout) gets no grace', async () => {
    const ip = `10.27.${Math.floor(Math.random() * 200)}.7`;
    const { s, spent, head } = await rotatedOnce(ip);
    expect(
      (await call(h, 'POST', '/api/v1/auth/logout', { body: { refresh_token: head }, ip })).status,
    ).toBeLessThan(300);
    expect(await familyLive(s.applicantId)).toBe(0);
    expect((await refresh(spent, ip)).status).toBe(401);
  });

  it('CONTROL: the same 9 s case with the grace disabled is a reuse (GRACE_DISABLED) and the family is revoked; enabled it rotates', async () => {
    const ids = createUuidV7Generator({ now: () => new Date() });
    const disabled = new KyselyIdentityStore(h.runtime.db, ids, 0);
    const enabled = new KyselyIdentityStore(h.runtime.db, ids);
    const run = async (store: KyselyIdentityStore) => {
      const ip = `10.28.${Math.floor(Math.random() * 200)}.7`;
      const { s, spent } = await rotatedOnce(ip);
      await ageReplacement(spent, 9);
      const headRow = await sql<{ ip_hash: string | null; ua: string | null }>`
        SELECT h.ip_hash, h.user_agent_summary AS ua FROM identity.auth_session p JOIN identity.auth_session h ON h.id = p.replaced_by_session_id
         WHERE p.refresh_token_sha256 = ${sha256Hex(spent)}`.execute(h.runtime.db);
      const out = await store.rotateSession(sha256Hex(spent), {
        id: ids.next(),
        refreshTokenSha256: sha256Hex(randomUUID()),
        ipHash: headRow.rows[0]?.ip_hash ?? null,
        userAgentSummary: headRow.rows[0]?.ua ?? null,
        expiresAt: new Date(Date.now() + 3_600_000),
      });
      return { out, live: await familyLive(s.applicantId) };
    };
    const off = await run(disabled);
    expect(off.out).toMatchObject({ kind: 'REUSE_DETECTED', cause: 'GRACE_DISABLED' });
    expect(off.live).toBe(0);
    const on = await run(enabled);
    expect(on.out).toMatchObject({ kind: 'ROTATED' });
    expect(on.live).toBe(2);
  });
});
