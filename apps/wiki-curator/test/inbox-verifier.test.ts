import { randomBytes, randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { WebAuthnAssertion } from '@prometheus/contracts';
import { SoftAuthenticator } from '@prometheus/infra-adapters/testing';
import { SimpleWebAuthnVerifier } from '@prometheus/infra-adapters/webauthn';
import { payloadSha256, sha256Hex } from '@prometheus/kernel';
import {
  INBOX_MAX_AGE_MS,
  verifyRequest,
  type RequestEvidence,
  type StoredRequest,
} from '../src/inbox/request-verifier.js';

/**
 * [T6 M-C2b][architect C1 section 5.2 (a)-(d), option-B memo sections 1 and 4 (G8)][guardrails: ADR-020 the curator re-verifies every backoffice request independently; a
 * tampered `payload_json` is `REJECTED_STEP_UP`; a revoked role or credential is refused] the curator's verdict from the database evidence and a FRESH signature check.
 * Each refusal has a row; the first row is the control that proves the fixture is accepted when nothing is wrong.
 */
const RP_ID = 'ops.it.example.eu';
const ORIGIN = 'https://ops.it.example.eu';
const NOW = new Date('2026-12-11T12:00:00.000Z');
const verifier = new SimpleWebAuthnVerifier();

interface World {
  readonly auth: SoftAuthenticator;
  readonly publicKeyCose: Uint8Array;
}
let world: World;

beforeAll(async () => {
  const auth = new SoftAuthenticator({ counterMode: 'fixed' });
  const options = await verifier.registrationOptions({
    rpId: RP_ID,
    rpName: 'it',
    userId: randomUUID(),
    userName: 'it',
    challenge: randomBytes(32),
    excludeCredentialIds: [],
  });
  const registered = await verifier.verifyRegistration({
    response: auth.register(options, ORIGIN),
    isExpectedChallenge: (c) => c === options.challenge,
    origin: ORIGIN,
    rpId: RP_ID,
  });
  if (!registered.verified) throw new Error('fixture registration failed');
  world = { auth, publicKeyCose: registered.publicKeyCose };
});

const ADMIN = randomUUID();
const payloadOf = (id: string): Record<string, unknown> => ({
  request_id: id,
  kind: 'ALLOWLIST_UPSERT',
  host: 'pw.edu.pl',
  country_iso2: 'PL',
  org_kind: 'UNIVERSITY',
  allow_subdomains: true,
  default_fetch_mode: 'HTTP_FIRST',
  active: true,
  reason: 'official site of the university',
});

interface Case {
  request: StoredRequest;
  evidence: RequestEvidence;
}

/** A request exactly as the ops-api would have stored it, with its evidence. */
function build(over: { payload?: Record<string, unknown>; role?: string; action?: string } = {}): Case {
  const id = randomUUID();
  const payload = over.payload ?? payloadOf(id);
  const challenge = randomBytes(32);
  const challengeSha = sha256Hex(challenge);
  const hash = payloadSha256(payload);
  const assertion = world.auth.assert(
    {
      challenge: challenge.toString('base64url'),
      rpId: RP_ID,
      timeout: 60_000,
      userVerification: 'required',
      allowCredentials: [],
    },
    ORIGIN,
  ) as unknown as WebAuthnAssertion;
  const createdAt = new Date(NOW.getTime() - 60_000);
  return {
    request: {
      id,
      kind: 'ALLOWLIST_UPSERT',
      payload,
      payloadSha256: hash,
      requestedByAdminId: ADMIN,
      challengeSha256: challengeSha,
      assertion,
      assertedSignCount: 0,
      createdAt,
    },
    evidence: {
      admin: { status: 'ACTIVE', role: over.role ?? 'SUPER_ADMIN' },
      roleMayRunAction: true,
      challenge: {
        purpose: 'STEP_UP',
        adminId: ADMIN,
        actionType: over.action ?? 'WIKI_ALLOWLIST_UPSERT',
        payloadSha256: hash,
        consumedAt: createdAt,
      },
      storedAssertion: {
        purpose: 'STEP_UP',
        adminId: ADMIN,
        credentialId: Buffer.from(assertion.rawId, 'base64url'),
        assertedSignCount: 0,
        clientDataJson: Buffer.from(assertion.response.clientDataJSON, 'base64url'),
        authenticatorData: Buffer.from(assertion.response.authenticatorData, 'base64url'),
        signature: Buffer.from(assertion.response.signature, 'base64url'),
      },
      credential: {
        adminId: ADMIN,
        credentialIdB64u: world.auth.credentialIdB64u,
        publicKeyCose: world.publicKeyCose,
        revoked: false,
        storedSignCount: 0,
      },
    },
  };
}
const verify = (c: Case, now = NOW) =>
  verifyRequest(c.request, c.evidence, { verifier, rpId: RP_ID, origin: ORIGIN, now });
const refused = async (c: Case) => {
  const v = await verify(c);
  return v.ok ? 'ACCEPTED' : `${v.outcome}:${v.detail}`;
};

describe('[T6-M-C2b][G8] the curator re-verifies a backoffice request', () => {
  it('CONTROL: a request whose payload, challenge, role and signature all hold is accepted, for the admin and role of the evidence', async () => {
    const v = await verify(build());
    expect(v).toEqual({ ok: true, action: 'WIKI_ALLOWLIST_UPSERT', adminId: ADMIN, role: 'SUPER_ADMIN' });
  });

  describe('the bytes (b): a payload changed after it was signed', () => {
    it('a swapped host with the OLD row hash is REJECTED_STEP_UP (the stored bytes no longer hash to what was stored)', async () => {
      const c = build();
      const tampered = {
        ...c.request,
        payload: { ...c.request.payload, host: 'pw.edu.pl.attacker.example' },
      };
      expect(await refused({ ...c, request: tampered })).toBe('REJECTED_STEP_UP:PAYLOAD_HASH_MISMATCH');
    });
    it('a swapped host WITH the row hash recomputed (a compromised ops-api tidying up) is REJECTED_STEP_UP: the challenge was made for the old hash', async () => {
      const c = build();
      const payload = { ...c.request.payload, host: 'phishing.example' };
      const tampered = { ...c.request, payload, payloadSha256: payloadSha256(payload) };
      expect(await refused({ ...c, request: tampered })).toBe('REJECTED_STEP_UP:CHALLENGE_MISMATCH');
    });
    it('a payload that no longer fits the action schema (a smuggled key, signed by a rogue client) is REJECTED_INVALID', async () => {
      const id = randomUUID();
      const payload = { ...payloadOf(id), smuggled: true };
      const c = build({ payload });
      expect(await refused({ ...c, request: { ...c.request, id } })).toBe('REJECTED_INVALID:PAYLOAD_SCHEMA');
    });
    it('a request_id that is not the row id is REJECTED_STEP_UP with a P1 (R1: the ops-api re-homed a valid proof on another row)', async () => {
      const c = build();
      const v = await verify({ ...c, request: { ...c.request, id: randomUUID() } });
      expect(v).toMatchObject({
        ok: false,
        outcome: 'REJECTED_STEP_UP',
        detail: 'REQUEST_ID_MISMATCH',
        raiseTicket: true,
      });
    });
    it('a smuggled key is REJECTED_INVALID and raises no ticket (b2: the signature covers these bytes, they are just not a payload the action accepts)', async () => {
      const id = randomUUID();
      const c = build({ payload: { ...payloadOf(id), smuggled: true } });
      expect(await verify({ ...c, request: { ...c.request, id } })).toMatchObject({
        ok: false,
        outcome: 'REJECTED_INVALID',
        raiseTicket: false,
      });
    });
  });

  describe('the stored assertion row (d0, item 23)', () => {
    const flip = (b: Uint8Array): Uint8Array => Buffer.from(b.map((x, i) => (i === 3 ? x ^ 0xff : x)));
    it.each([
      ['no row at all', (c: Case) => ({ ...c.evidence, storedAssertion: undefined })],
      [
        'a row of another admin',
        (c: Case) => ({
          ...c.evidence,
          storedAssertion: { ...c.evidence.storedAssertion!, adminId: randomUUID() },
        }),
      ],
      [
        'a LOGIN row',
        (c: Case) => ({
          ...c.evidence,
          storedAssertion: { ...c.evidence.storedAssertion!, purpose: 'LOGIN' },
        }),
      ],
      [
        'another counter',
        (c: Case) => ({
          ...c.evidence,
          storedAssertion: { ...c.evidence.storedAssertion!, assertedSignCount: 7 },
        }),
      ],
      [
        'other clientDataJSON bytes',
        (c: Case) => ({
          ...c.evidence,
          storedAssertion: {
            ...c.evidence.storedAssertion!,
            clientDataJson: flip(c.evidence.storedAssertion!.clientDataJson),
          },
        }),
      ],
      [
        'other authenticatorData bytes',
        (c: Case) => ({
          ...c.evidence,
          storedAssertion: {
            ...c.evidence.storedAssertion!,
            authenticatorData: flip(c.evidence.storedAssertion!.authenticatorData),
          },
        }),
      ],
      [
        'another signature',
        (c: Case) => ({
          ...c.evidence,
          storedAssertion: {
            ...c.evidence.storedAssertion!,
            signature: flip(c.evidence.storedAssertion!.signature),
          },
        }),
      ],
      [
        'another credential id',
        (c: Case) => ({
          ...c.evidence,
          storedAssertion: {
            ...c.evidence.storedAssertion!,
            credentialId: flip(c.evidence.storedAssertion!.credentialId),
          },
        }),
      ],
    ] as const)(
      '%s is REJECTED_STEP_UP ASSERTION_ROW_MISMATCH with a P1 (the CONTROL above accepts the untouched row)',
      async (_name, mutate) => {
        const c = build();
        const v = await verify({ ...c, evidence: mutate(c) });
        expect(v).toMatchObject({
          ok: false,
          outcome: 'REJECTED_STEP_UP',
          detail: 'ASSERTION_ROW_MISMATCH',
          raiseTicket: true,
        });
      },
    );
  });

  describe('the admin and the live role table (a)', () => {
    it.each([
      [
        'a suspended admin',
        { admin: { status: 'SUSPENDED', role: 'SUPER_ADMIN' } },
        'REJECTED_ROLE:ADMIN_NOT_ACTIVE',
      ],
      ['an unknown admin', { admin: undefined }, 'REJECTED_ROLE:ADMIN_NOT_ACTIVE'],
      [
        'a role outside the writers (STUDENT_SUPPORT)',
        { admin: { status: 'ACTIVE', role: 'STUDENT_SUPPORT' } },
        'REJECTED_ROLE:ROLE_OUTSIDE_CEILING',
      ],
      [
        'a role outside the writers (FINANCE_ANALYST)',
        { admin: { status: 'ACTIVE', role: 'FINANCE_ANALYST' } },
        'REJECTED_ROLE:ROLE_OUTSIDE_CEILING',
      ],
      [
        'OPS_MANAGER on the allow-list (L9: SUPER_ADMIN only, hard-coded)',
        { admin: { status: 'ACTIVE', role: 'OPS_MANAGER' } },
        'REJECTED_ROLE:ALLOWLIST_IS_SUPER_ADMIN_ONLY',
      ],
      [
        'a role the founder revoked after the request was queued',
        { roleMayRunAction: false },
        'REJECTED_ROLE:CAPABILITY_NOT_GRANTED',
      ],
    ] as const)('%s is refused', async (_name, over, expected) => {
      const c = build();
      expect(await refused({ ...c, evidence: { ...c.evidence, ...over } })).toBe(expected);
    });
  });

  describe('the challenge (c)', () => {
    it.each([
      ["another admin's challenge", { adminId: randomUUID() }],
      ['a LOGIN challenge', { purpose: 'LOGIN' }],
      ['a challenge for another action', { actionType: 'WIKI_CRAWL_TRIGGER' }],
      ['a challenge for another payload', { payloadSha256: sha256Hex('other') }],
      ['a challenge that was never consumed', { consumedAt: null }],
      [
        'a challenge consumed at another instant than the request was queued',
        { consumedAt: new Date(NOW.getTime() - 30_000) },
      ],
    ] as const)('%s is REJECTED_STEP_UP', async (_name, over) => {
      const c = build();
      if (c.evidence.challenge === undefined) throw new Error('fixture');
      expect(
        await refused({ ...c, evidence: { ...c.evidence, challenge: { ...c.evidence.challenge, ...over } } }),
      ).toBe('REJECTED_STEP_UP:CHALLENGE_MISMATCH');
    });
    it('a missing challenge row is REJECTED_STEP_UP', async () => {
      const c = build();
      expect(await refused({ ...c, evidence: { ...c.evidence, challenge: undefined } })).toBe(
        'REJECTED_STEP_UP:CHALLENGE_MISMATCH',
      );
    });
  });

  describe('the signature (d)', () => {
    it('an assertion signed by ANOTHER key is REJECTED_STEP_UP', async () => {
      const c = build();
      const stranger = new SoftAuthenticator({ counterMode: 'fixed' });
      const options = {
        challenge:
          Buffer.from(c.request.assertion.response.clientDataJSON, 'base64url')
            .toString('utf8')
            .match(/"challenge":"([^"]+)"/)?.[1] ?? '',
        rpId: RP_ID,
        timeout: 60_000,
        userVerification: 'required' as const,
        allowCredentials: [],
      };
      const forged = {
        ...stranger.assert(options, ORIGIN),
        id: world.auth.credentialIdB64u,
        rawId: world.auth.credentialIdB64u,
      } as unknown as WebAuthnAssertion;
      // the rogue proof WAS recorded by the database (the ops-api login can call the consume definer): the stored row agrees, the signature does not verify
      const stored = {
        ...c.evidence.storedAssertion!,
        clientDataJson: Buffer.from(forged.response.clientDataJSON, 'base64url'),
        authenticatorData: Buffer.from(forged.response.authenticatorData, 'base64url'),
        signature: Buffer.from(forged.response.signature, 'base64url'),
      };
      expect(
        await refused({
          request: { ...c.request, assertion: forged },
          evidence: { ...c.evidence, storedAssertion: stored },
        }),
      ).toBe('REJECTED_STEP_UP:ASSERTION_INVALID');
    });
    it('an assertion for ANOTHER origin is REJECTED_STEP_UP', async () => {
      const c = build();
      const v = await verifyRequest(c.request, c.evidence, {
        verifier,
        rpId: RP_ID,
        origin: 'https://evil.example',
        now: NOW,
      });
      expect(v.ok ? 'ACCEPTED' : `${v.outcome}:${v.detail}`).toBe('REJECTED_STEP_UP:ASSERTION_INVALID');
    });
    it('an assertion for ANOTHER relying party is REJECTED_STEP_UP', async () => {
      const c = build();
      const v = await verifyRequest(c.request, c.evidence, {
        verifier,
        rpId: 'ops.other.example',
        origin: ORIGIN,
        now: NOW,
      });
      expect(v.ok ? 'ACCEPTED' : `${v.outcome}:${v.detail}`).toBe('REJECTED_STEP_UP:ASSERTION_INVALID');
    });
    it('a revoked credential, and a credential of another admin, are REJECTED_STEP_UP', async () => {
      const c = build();
      if (c.evidence.credential === undefined) throw new Error('fixture');
      expect(
        await refused({
          ...c,
          evidence: { ...c.evidence, credential: { ...c.evidence.credential, revoked: true } },
        }),
      ).toBe('REJECTED_STEP_UP:CREDENTIAL_NOT_USABLE');
      expect(
        await refused({
          ...c,
          evidence: { ...c.evidence, credential: { ...c.evidence.credential, adminId: randomUUID() } },
        }),
      ).toBe('REJECTED_STEP_UP:CREDENTIAL_NOT_USABLE');
      expect(await refused({ ...c, evidence: { ...c.evidence, credential: undefined } })).toBe(
        'REJECTED_STEP_UP:CREDENTIAL_NOT_USABLE',
      );
    });
    it('a request whose challenge hash is not the one the assertion signed is REJECTED_STEP_UP', async () => {
      const c = build();
      const other = sha256Hex('another challenge');
      const challenge = c.evidence.challenge;
      if (challenge === undefined) throw new Error('fixture');
      expect(await refused({ ...c, request: { ...c.request, challengeSha256: other } })).toBe(
        'REJECTED_STEP_UP:CHALLENGE_NOT_SIGNED',
      );
    });
    it('a counter above the stored one is REJECTED_STEP_UP (the curator never advances it)', async () => {
      const c = build();
      // the database recorded the same counter it was shown, so the stored row agrees and the check that fires is the counter one
      const evidence = {
        ...c.evidence,
        storedAssertion: { ...c.evidence.storedAssertion!, assertedSignCount: 5 },
      };
      expect(await refused({ request: { ...c.request, assertedSignCount: 5 }, evidence })).toBe(
        'REJECTED_STEP_UP:COUNTER_AHEAD_OF_STORE',
      );
    });
  });

  it('a request older than 24 hours is REJECTED_STEP_UP INBOX_EXPIRED, one just inside the window is not', async () => {
    const c = build();
    const late = new Date(c.request.createdAt.getTime() + INBOX_MAX_AGE_MS + 1);
    expect((await verify(c, late)).ok).toBe(false);
    const v = await verify(c, late);
    expect(v.ok ? '' : v.detail).toBe('INBOX_EXPIRED');
    expect((await verify(c, new Date(c.request.createdAt.getTime() + INBOX_MAX_AGE_MS - 1))).ok).toBe(true);
  });

  it('a kind the catalogue does not know is REJECTED_INVALID', async () => {
    const c = build();
    expect(await refused({ ...c, request: { ...c.request, kind: 'ALLOWLIST_PURGE' as never } })).toBe(
      'REJECTED_INVALID:UNKNOWN_KIND',
    );
  });

  it('a step-up failure raises a ticket, a role or schema refusal does not', async () => {
    const c = build();
    const tampered = await verify({ ...c, request: { ...c.request, payloadSha256: sha256Hex('x') } });
    const role = await verify({ ...c, evidence: { ...c.evidence, roleMayRunAction: false } });
    expect(tampered.ok ? null : tampered.raiseTicket).toBe(true);
    expect(role.ok ? null : role.raiseTicket).toBe(false);
  });
});
