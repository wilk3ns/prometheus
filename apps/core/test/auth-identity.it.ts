import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { pgErrorCode } from '@prometheus/db';
import { renderCopy } from '@prometheus/copy';
import {
  PASS,
  call,
  latestMail,
  magicTokenOf,
  mintIdToken,
  otpOf,
  randomIp,
  serverNonce,
  signInEmail,
  signInOidc,
  uniqueEmail,
  type Harness,
  openHarness,
} from './support/core-it.js';

/**
 * [T3-G3] Auth, OIDC nonce replay & refresh-family security on real Postgres + Valkey + mock-oidc + Mailpit.
 */
describe('[T3-G3] auth-identity: OIDC, email OTP / magic link, linking, refresh rotation', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await openHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  const oidc = (provider: 'google' | 'apple', idToken: string, turnstile = PASS) =>
    call(h, 'POST', `/api/v1/auth/oauth/${provider}`, {
      body: { id_token: idToken, turnstile_token: turnstile },
    });

  it('Google and Apple sign-in via mock-oidc JWKS succeed and create PROFILE_INCOMPLETE applicants', async () => {
    const g = await signInOidc(h, 'GOOGLE', `g-${randomUUID()}`, uniqueEmail('g'));
    const a = await signInOidc(h, 'APPLE', `a-${randomUUID()}`, uniqueEmail('a'));
    for (const s of [g, a]) {
      const row = await h.runtime.db
        .selectFrom('identity.applicant')
        .select(['status', 'dob', 'citizenship_country', 'residence_country'])
        .where('id', '=', s.applicantId)
        .executeTakeFirstOrThrow();
      expect(row).toEqual({
        status: 'PROFILE_INCOMPLETE',
        dob: null,
        citizenship_country: null,
        residence_country: null,
      });
    }
  });

  it('a consumed nonce cannot be replayed (401 OIDC_TOKEN_INVALID)', async () => {
    const nonce = await serverNonce(h, 'GOOGLE');
    const token = await mintIdToken('GOOGLE', {
      sub: `r-${randomUUID()}`,
      email: uniqueEmail('r'),
      email_verified: true,
      nonce,
    });
    expect((await oidc('google', token)).status).toBe(200);
    const replay = await oidc('google', token);
    expect(replay.status).toBe(401);
    expect(replay.body['code']).toBe('OIDC_TOKEN_INVALID');
  });

  it('wrong iss / aud, expired, foreign-key-signed, unminted-nonce and cross-provider tokens fail 401', async () => {
    const claims = async (extra: Record<string, unknown> = {}) => ({
      sub: `x-${randomUUID()}`,
      email: uniqueEmail('x'),
      email_verified: true,
      nonce: await serverNonce(h, 'GOOGLE'),
      ...extra,
    });
    const now = Math.floor(Date.now() / 1000);
    const cases = [
      await mintIdToken('GOOGLE', await claims({ iss: 'https://accounts.google.com' })),
      await mintIdToken('GOOGLE', await claims({ aud: 'someone-else' })),
      await mintIdToken('GOOGLE', await claims({ iat: now - 7200, exp: now - 3600 })),
      await mintIdToken('GOOGLE', await claims(), 'rogue'),
      await mintIdToken('GOOGLE', await claims({ nonce: 'never-minted-nonce-value-0123456789abcdef' })),
    ];
    for (const token of cases) {
      const r = await oidc('google', token);
      expect(r.status).toBe(401);
      expect(r.body['code']).toBe('OIDC_TOKEN_INVALID');
    }
    // an Apple-issued token presented to the Google endpoint (and a Google nonce on Apple) fails too
    const apple = await mintIdToken('APPLE', await claims());
    expect((await oidc('google', apple)).status).toBe(401);
  });

  it('a failing Turnstile token fails 403 TURNSTILE_FAILED before the ID token is even looked at', async () => {
    const r = await oidc('google', 'not-even-a-jwt', 'bad-turnstile-token');
    expect(r.status).toBe(403);
    expect(r.body['code']).toBe('TURNSTILE_FAILED');
    expect(r.headers.get('content-type')).toContain('application/problem+json');
    const e = await call(h, 'POST', '/api/v1/auth/email/start', {
      body: { email: uniqueEmail('t'), turnstile_token: 'nope', preferred_language: 'en' },
    });
    expect(e.status).toBe(403);
  });

  it('email sign-in delivers the verbatim COPY-U1 OTP mail (code + magic link) to Mailpit', async () => {
    const email = uniqueEmail('mail');
    const start = await call(h, 'POST', '/api/v1/auth/email/start', {
      body: { email, turnstile_token: PASS, preferred_language: 'ru' },
    });
    expect(start.status).toBe(202);
    expect(typeof start.body['challenge_expires_at']).toBe('string');
    const mail = await latestMail(email);
    const otp = otpOf(mail);
    expect(mail.Subject).toBe(renderCopy('ru', 'email.signin_otp.subject', { otp }, { escape: 'none' }));
    const token = magicTokenOf(mail);
    expect(mail.HTML).toContain(
      renderCopy(
        'ru',
        'email.signin_otp.body',
        { otp, magic_link_url: `http://localhost:5173/auth/magic#token=${token}`, expires_minutes: 10 },
        { escape: 'html' },
      ),
    );
    // the magic link signs in exactly once
    const viaLink = await call(h, 'POST', '/api/v1/auth/email/verify', { body: { magic_token: token } });
    expect(viaLink.status).toBe(200);
    expect(
      (await call(h, 'POST', '/api/v1/auth/email/verify', { body: { magic_token: token } })).status,
    ).toBe(401);
    expect((await call(h, 'POST', '/api/v1/auth/email/verify', { body: { email, otp } })).status).toBe(401);
  });

  it('5 bad OTP attempts kill the challenge: the 6th attempt with the RIGHT code still fails 401', async () => {
    const email = uniqueEmail('otp');
    await call(h, 'POST', '/api/v1/auth/email/start', {
      body: { email, turnstile_token: PASS, preferred_language: 'az' },
    });
    const otp = otpOf(await latestMail(email));
    const wrong = otp === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i += 1) {
      expect(
        (await call(h, 'POST', '/api/v1/auth/email/verify', { body: { email, otp: wrong } })).status,
      ).toBe(401);
    }
    const sixth = await call(h, 'POST', '/api/v1/auth/email/verify', { body: { email, otp } });
    expect(sixth.status).toBe(401);
    expect(sixth.body['code']).toBe('UNAUTHENTICATED');
  });

  it('Valkey rate limits: 10/min per IP and 5/h per email -> 429 RATE_LIMITED', async () => {
    const ip = randomIp();
    const statuses: number[] = [];
    for (let i = 0; i < 11; i += 1) {
      statuses.push(
        (
          await call(h, 'POST', '/api/v1/auth/email/start', {
            ip,
            body: { email: uniqueEmail(`ip${i}`), turnstile_token: PASS, preferred_language: 'en' },
          })
        ).status,
      );
    }
    expect(statuses.slice(0, 10).every((s) => s === 202)).toBe(true);
    expect(statuses[10]).toBe(429);
    const email = uniqueEmail('perEmail');
    const perEmail: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      perEmail.push(
        (
          await call(h, 'POST', '/api/v1/auth/email/start', {
            body: { email, turnstile_token: PASS, preferred_language: 'en' },
          })
        ).status,
      );
    }
    expect(perEmail).toEqual([202, 202, 202, 202, 202, 429]);
  });

  it('linking Google / Apple to a verified-email account keeps the original identity anchor', async () => {
    const email = uniqueEmail('link');
    const viaEmail = await signInEmail(h, email);
    const anchor = async () =>
      await h.runtime.db
        .selectFrom('identity.applicant')
        .select(['identity_anchor_hmac', 'google_sub', 'apple_sub'])
        .where('id', '=', viaEmail.applicantId)
        .executeTakeFirstOrThrow();
    const before = await anchor();
    const google = await signInOidc(h, 'GOOGLE', `lg-${randomUUID()}`, email);
    const apple = await signInOidc(h, 'APPLE', `la-${randomUUID()}`, email);
    expect(google.applicantId).toBe(viaEmail.applicantId);
    expect(apple.applicantId).toBe(viaEmail.applicantId);
    const after = await anchor();
    expect(after.identity_anchor_hmac).toBe(before.identity_anchor_hmac);
    expect(after.google_sub).not.toBeNull();
    expect(after.apple_sub).not.toBeNull();
    // the SQL trigger rejects any anchor mutation, even by app_core directly
    try {
      await h.runtime.db
        .updateTable('identity.applicant')
        .set({ identity_anchor_hmac: 'f'.repeat(64) })
        .where('id', '=', viaEmail.applicantId)
        .execute();
      expect.unreachable('anchor mutated');
    } catch (error) {
      expect(pgErrorCode(error)).toBe('23514');
    }
    // an unverified provider email never links to the existing account
    const unverified = await mintIdToken('GOOGLE', {
      sub: `lu-${randomUUID()}`,
      email,
      email_verified: false,
      nonce: await serverNonce(h, 'GOOGLE'),
    });
    expect((await oidc('google', unverified)).status).toBe(401);
  });

  it('[HIGH-2] pre-account takeover: unverified IdP emails create nothing; an email proof evicts squatted OIDC links', async () => {
    // 1. an IdP asserting an address it has not verified can neither create nor link an account
    const victim = uniqueEmail('victim');
    const squat = await mintIdToken('GOOGLE', {
      sub: `attacker-${randomUUID()}`,
      email: victim,
      email_verified: false,
      nonce: await serverNonce(h, 'GOOGLE'),
    });
    const refused = await oidc('google', squat);
    expect(refused.status).toBe(401);
    expect(refused.body['code']).toBe('OIDC_TOKEN_INVALID');
    // 2. defence in depth for rows created before the fix: an unverified account carrying an attacker's sub
    const attackerSub = `legacy-${randomUUID()}`;
    const attacker = await signInOidc(h, 'GOOGLE', attackerSub, uniqueEmail('legacy'));
    const legacyEmail = (
      await h.runtime.db
        .selectFrom('identity.applicant')
        .select('personal_email')
        .where('id', '=', attacker.applicantId)
        .executeTakeFirstOrThrow()
    ).personal_email;
    await h.runtime.db
      .updateTable('identity.applicant')
      .set({ email_verified_at: null })
      .where('id', '=', attacker.applicantId)
      .execute();
    // the real owner proves the inbox by OTP and lands in the row: the foreign link and all sessions are gone
    const owner = await signInEmail(h, legacyEmail);
    expect(owner.applicantId).toBe(attacker.applicantId);
    const row = await h.runtime.db
      .selectFrom('identity.applicant')
      .select(['google_sub', 'apple_sub', 'email_verified_at'])
      .where('id', '=', owner.applicantId)
      .executeTakeFirstOrThrow();
    expect(row.google_sub).toBeNull();
    expect(row.apple_sub).toBeNull();
    expect(row.email_verified_at).not.toBeNull();
    expect((await call(h, 'GET', '/api/v1/auth/sessions', { token: attacker.accessToken })).status).toBe(401);
    expect(
      (await call(h, 'POST', '/api/v1/auth/refresh', { body: { refresh_token: attacker.refreshToken } }))
        .status,
    ).toBe(401);
    expect((await call(h, 'GET', '/api/v1/auth/sessions', { token: owner.accessToken })).status).toBe(200);
    // the attacker's IdP identity no longer reaches the owner's data
    const back = await mintIdToken('GOOGLE', {
      sub: attackerSub,
      email: legacyEmail,
      email_verified: false,
      nonce: await serverNonce(h, 'GOOGLE'),
    });
    expect((await oidc('google', back)).status).toBe(401);
  });

  it('[MEDIUM-4] POST /auth/nonce is rate limited per IP', async () => {
    const ip = randomIp();
    const statuses: number[] = [];
    for (let i = 0; i < 31; i += 1) {
      statuses.push(
        (await call(h, 'POST', '/api/v1/auth/nonce', { ip, body: { provider: 'GOOGLE' } })).status,
      );
    }
    expect(statuses.slice(0, 30).every((x) => x === 201)).toBe(true);
    expect(statuses[30]).toBe(429);
  });

  it('[HIGH-4][MEDIUM-4] the TTL purge removes spent challenges and nonces', async () => {
    await sql`UPDATE identity.email_otp_challenge SET consumed_at = now() - interval '2 hours' WHERE consumed_at IS NOT NULL`.execute(
      h.runtime.db,
    );
    await sql`UPDATE identity.oidc_nonce SET expires_at = now() - interval '2 hours' WHERE consumed_at IS NOT NULL`.execute(
      h.runtime.db,
    );
    const purged = await h.runtime.auth.purgeExpired();
    expect(purged.challenges).toBeGreaterThan(0);
    expect(purged.nonces).toBeGreaterThan(0);
    const left = await sql<{ n: string }>`
      SELECT count(*) AS n FROM identity.email_otp_challenge WHERE consumed_at < now() - interval '1 hour'`.execute(
      h.runtime.db,
    );
    expect(left.rows[0]?.n).toBe('0');
  });

  it('presenting an already-rotated refresh token revokes the ENTIRE family (401)', async () => {
    const s = await signInOidc(h, 'GOOGLE', `rf-${randomUUID()}`, uniqueEmail('rf'));
    const r1 = await call(h, 'POST', '/api/v1/auth/refresh', { body: { refresh_token: s.refreshToken } });
    expect(r1.status).toBe(200);
    const next = String(r1.body['refresh_token']);
    const nextAccess = String(r1.body['access_token']);
    expect((await call(h, 'GET', '/api/v1/auth/sessions', { token: nextAccess })).status).toBe(200);
    // reuse of the rotated token
    const reuse = await call(h, 'POST', '/api/v1/auth/refresh', { body: { refresh_token: s.refreshToken } });
    expect(reuse.status).toBe(401);
    // the whole family is dead: the newest refresh token and both access tokens
    expect((await call(h, 'POST', '/api/v1/auth/refresh', { body: { refresh_token: next } })).status).toBe(
      401,
    );
    expect((await call(h, 'GET', '/api/v1/auth/sessions', { token: nextAccess })).status).toBe(401);
    expect((await call(h, 'GET', '/api/v1/auth/sessions', { token: s.accessToken })).status).toBe(401);
    const { rows } = await sql<{ live: string }>`
      SELECT count(*) FILTER (WHERE revoked_at IS NULL) AS live FROM identity.auth_session
       WHERE applicant_id = ${s.applicantId}::uuid`.execute(h.runtime.db);
    expect(rows[0]?.live).toBe('0');
  });

  it('refresh via the HttpOnly cookie, logout, and session revocation scoped to the owner (404 otherwise) [GR-SEC session transport, ADR-S-T7-07]', async () => {
    const appOrigin = h.runtime.sessionOrigins[0] ?? '';
    const s = await signInOidc(h, 'GOOGLE', `ck-${randomUUID()}`, uniqueEmail('ck'));
    const viaCookie = await call(h, 'POST', '/api/v1/auth/refresh', {
      headers: { cookie: `__Host-prom_rt=${s.refreshToken}`, origin: appOrigin },
    });
    expect(viaCookie.status).toBe(200);
    const setCookie = viaCookie.headers.get('set-cookie') ?? '';
    expect(setCookie).toMatch(/^__Host-prom_rt=[^;]+/);
    for (const attribute of [/HttpOnly/i, /Secure/i, /SameSite=Strict/i, /Path=\/(;|$)/i])
      expect(setCookie).toMatch(attribute);
    expect(setCookie).not.toMatch(/Domain=/i);
    // a browser (Origin present) never reads the refresh token from JSON
    expect(viaCookie.body).not.toHaveProperty('refresh_token');
    const rotated = /^__Host-prom_rt=([^;]+)/.exec(setCookie)?.[1] ?? '';
    expect(rotated).not.toBe('');
    const other = await signInOidc(h, 'GOOGLE', `ot-${randomUUID()}`, uniqueEmail('ot'));
    const mine = await call(h, 'GET', '/api/v1/auth/sessions', {
      token: String(viaCookie.body['access_token']),
    });
    const ids = (mine.body['sessions'] as Array<{ id: string }>).map((x) => x.id);
    expect(ids.length).toBe(1);
    expect(
      (await call(h, 'DELETE', `/api/v1/auth/sessions/${ids[0]}`, { token: other.accessToken })).status,
    ).toBe(404);
    const out = await call(h, 'POST', '/api/v1/auth/logout', {
      headers: { cookie: `__Host-prom_rt=${rotated}`, origin: appOrigin },
    });
    expect(out.status).toBe(204);
    expect(out.headers.get('set-cookie')).toMatch(/__Host-prom_rt=;/);
    expect(
      (await call(h, 'GET', '/api/v1/auth/sessions', { token: String(viaCookie.body['access_token']) }))
        .status,
    ).toBe(401);
  });

  it('refresh / logout refuse any origin that is not the exact app origin, and the failing refusals leave the session alive [ADR-S-T7-07 controls]', async () => {
    const appOrigin = h.runtime.sessionOrigins[0] ?? '';
    const s = await signInOidc(h, 'GOOGLE', `og-${randomUUID()}`, uniqueEmail('og'));
    const cookie = `__Host-prom_rt=${s.refreshToken}`;
    for (const origin of [
      'https://evil.example',
      `${appOrigin}.evil.example`,
      `${appOrigin}/`,
      appOrigin.replace(/^http:/, 'https:'),
      'null',
    ]) {
      for (const path of ['/api/v1/auth/refresh', '/api/v1/auth/logout']) {
        const r = await call(h, 'POST', path, { headers: { cookie, origin } });
        expect(r.status, `${path} from ${origin}`).toBe(403);
        expect(r.body['detail']).toBe('ORIGIN_NOT_ALLOWED');
        expect(r.headers.get('set-cookie')).toBeNull();
      }
    }
    // the cookie without any Origin is no browser request: refused too, and a refused request rotates and revokes nothing
    expect((await call(h, 'POST', '/api/v1/auth/refresh', { headers: { cookie } })).status).toBe(403);
    expect(
      (
        await call(h, 'POST', '/api/v1/auth/refresh', {
          body: { refresh_token: s.refreshToken },
          headers: { origin: 'https://evil.example' },
        })
      ).status,
    ).toBe(403);
    expect((await call(h, 'GET', '/api/v1/auth/sessions', { token: s.accessToken })).status).toBe(200);
    // the old un-prefixed cookie is not a session transport any more
    expect(
      (
        await call(h, 'POST', '/api/v1/auth/refresh', {
          headers: { cookie: `prom_rt=${s.refreshToken}`, origin: appOrigin },
        })
      ).status,
    ).toBe(401);
    // the pure-API path (no Origin, no cookie) still gets the token in JSON
    const api = await call(h, 'POST', '/api/v1/auth/refresh', { body: { refresh_token: s.refreshToken } });
    expect(api.status).toBe(200);
    expect(typeof api.body['refresh_token']).toBe('string');
  });
  it('[R1 C2 vanta] GET /auth/session is a side-effect-free probe: signed-out is a 200 {signed_in:false}; a live cookie is {signed_in:true}, never rotates, never sets a cookie and carries no token', async () => {
    const appOrigin = h.runtime.sessionOrigins[0] ?? '';
    const s = await signInOidc(h, 'GOOGLE', `pr-${randomUUID()}`, uniqueEmail('pr'));
    const cookie = `__Host-prom_rt=${s.refreshToken}`;
    const tokenRows = async (): Promise<string> =>
      String(
        (
          await sql<{
            n: string;
          }>`SELECT count(*)::text AS n FROM identity.auth_session WHERE applicant_id = ${s.applicantId}::uuid`.execute(
            h.runtime.db,
          )
        ).rows[0]?.n,
      );
    const before = await tokenRows();
    // signed out: no cookie, no Origin (a same-origin GET): 200, never a 401
    const out = await call(h, 'GET', '/api/v1/auth/session', {});
    expect(out.status).toBe(200);
    expect(out.body).toEqual({ signed_in: false });
    // signed in, as a browser sends it (cookie + exact Origin), several times: still the SAME token (no rotation)
    for (let i = 0; i < 3; i += 1) {
      const live = await call(h, 'GET', '/api/v1/auth/session', { headers: { cookie, origin: appOrigin } });
      expect(live.status).toBe(200);
      expect(live.body).toEqual({ signed_in: true });
      expect(live.headers.get('set-cookie')).toBeNull();
      expect(live.headers.get('cache-control')).toBe('no-store');
    }
    expect(await tokenRows()).toBe(before);
    // a same-origin GET without Origin (Sec-Fetch-Site: same-origin) is accepted; without that proof the cookie is refused
    expect(
      (await call(h, 'GET', '/api/v1/auth/session', { headers: { cookie, 'sec-fetch-site': 'same-origin' } }))
        .body,
    ).toEqual({ signed_in: true });
    expect((await call(h, 'GET', '/api/v1/auth/session', { headers: { cookie } })).status).toBe(403);
    // FAILING CONTROL: another origin is refused (the exact-Origin rule), and the refusal leaves the session alive
    const evil = await call(h, 'GET', '/api/v1/auth/session', {
      headers: { cookie, origin: 'https://evil.example' },
    });
    expect(evil.status).toBe(403);
    expect(evil.body['detail']).toBe('ORIGIN_NOT_ALLOWED');
    // a garbage cookie is signed-out, not an error
    expect(
      (
        await call(h, 'GET', '/api/v1/auth/session', {
          headers: { cookie: '__Host-prom_rt=nope', origin: appOrigin },
        })
      ).body,
    ).toEqual({ signed_in: false });
    // refresh semantics are unchanged: the cookie still refreshes ONCE; the spent token then probes false, and the probe does not revoke the family that a reuse would
    const rotated = await call(h, 'POST', '/api/v1/auth/refresh', { headers: { cookie, origin: appOrigin } });
    expect(rotated.status).toBe(200);
    const next = /^__Host-prom_rt=([^;]+)/.exec(rotated.headers.get('set-cookie') ?? '')?.[1] ?? '';
    expect(
      (await call(h, 'GET', '/api/v1/auth/session', { headers: { cookie, origin: appOrigin } })).body,
    ).toEqual({ signed_in: false });
    expect(
      (
        await call(h, 'GET', '/api/v1/auth/session', {
          headers: { cookie: `__Host-prom_rt=${next}`, origin: appOrigin },
        })
      ).body,
    ).toEqual({ signed_in: true });
  });
});
