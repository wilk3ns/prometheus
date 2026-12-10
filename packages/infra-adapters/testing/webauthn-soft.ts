import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import type {
  WebAuthnAssertionJson,
  WebAuthnCreationOptions,
  WebAuthnRegistrationJson,
  WebAuthnRequestOptions,
} from '@prometheus/infra-ports';

/**
 * A software WebAuthn authenticator for tests and the local smoke (TC-19 F-15): node:crypto ES256 keys, attestation `none`, authenticatorData =
 * rpIdHash || flags(UP | UV | AT on registration) || signCount(BE32) || attestedCredentialData, the assertion signature over
 * authData || sha256(clientDataJSON). The counter is configurable, including a key that always reports 0. Never imported by `prod.ts`.
 */
const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;

const sha256 = (data: Buffer | string): Buffer => createHash('sha256').update(data).digest();

/** The CBOR subset a COSE key and a `none` attestation object need: unsigned and negative integers, byte strings, text strings, maps. */
type Cbor = number | Buffer | string | ReadonlyMap<number | string, Cbor>;

function head(major: number, value: number): Buffer {
  if (value < 24) return Buffer.from([(major << 5) | value]);
  if (value < 256) return Buffer.from([(major << 5) | 24, value]);
  return Buffer.from([(major << 5) | 25, value >> 8, value & 0xff]);
}

function cbor(value: Cbor): Buffer {
  if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8');
    return Buffer.concat([head(3, bytes.length), bytes]);
  }
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  const parts: Buffer[] = [head(5, value.size)];
  for (const [k, v] of value) parts.push(cbor(k), cbor(v));
  return Buffer.concat(parts);
}

const counterBytes = (n: number): Buffer => {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(n);
  return out;
};

export interface SoftAuthenticatorOptions {
  /** The counter the NEXT assertion reports minus one (default 0: the first assertion reports 1). */
  readonly signCount?: number;
  /** `fixed`: every assertion reports `signCount` as is (a zero-counter authenticator with 0). Default `increment`. */
  readonly counterMode?: 'increment' | 'fixed';
  /** Set the UV flag (default true). `false` models a key that proved presence only. */
  readonly userVerified?: boolean;
}

export class SoftAuthenticator {
  readonly credentialId: Buffer = randomBytes(32);
  private readonly privateKey: KeyObject;
  private readonly cosePublicKey: Buffer;
  private count: number;
  private readonly counterMode: 'increment' | 'fixed';
  userVerified: boolean;
  userHandle: Buffer | undefined;

  constructor(options: SoftAuthenticatorOptions = {}) {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.privateKey = privateKey;
    const jwk = publicKey.export({ format: 'jwk' });
    this.cosePublicKey = cbor(
      new Map<number, Cbor>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(jwk.x ?? '', 'base64url')],
        [-3, Buffer.from(jwk.y ?? '', 'base64url')],
      ]),
    );
    this.count = options.signCount ?? 0;
    this.counterMode = options.counterMode ?? 'increment';
    this.userVerified = options.userVerified ?? true;
  }

  get credentialIdB64u(): string {
    return this.credentialId.toString('base64url');
  }

  /** What the authenticator would report next, without advancing. */
  get signCount(): number {
    return this.count;
  }

  setSignCount(n: number): void {
    this.count = n;
  }

  private flags(extra = 0): number {
    return FLAG_UP | (this.userVerified ? FLAG_UV : 0) | extra;
  }

  register(options: WebAuthnCreationOptions, origin: string): WebAuthnRegistrationJson {
    this.userHandle = Buffer.from(options.user.id, 'base64url');
    const clientDataJSON = Buffer.from(
      JSON.stringify({ type: 'webauthn.create', challenge: options.challenge, origin, crossOrigin: false }),
    );
    const attested = Buffer.concat([
      Buffer.alloc(16),
      Buffer.from([this.credentialId.length >> 8, this.credentialId.length & 0xff]),
      this.credentialId,
      this.cosePublicKey,
    ]);
    const authData = Buffer.concat([
      sha256(options.rp.id),
      Buffer.from([this.flags(FLAG_AT)]),
      counterBytes(this.count),
      attested,
    ]);
    const attestationObject = cbor(
      new Map<number | string, Cbor>([
        ['fmt', 'none'],
        ['attStmt', new Map()],
        ['authData', authData],
      ]),
    );
    return {
      id: this.credentialIdB64u,
      rawId: this.credentialIdB64u,
      type: 'public-key',
      response: {
        clientDataJSON: clientDataJSON.toString('base64url'),
        attestationObject: attestationObject.toString('base64url'),
        transports: ['usb'],
      },
      authenticatorAttachment: 'cross-platform',
      clientExtensionResults: {},
    };
  }

  /** One assertion over `options.challenge` for `origin`; advances the counter unless the authenticator is `fixed`. */
  assert(options: WebAuthnRequestOptions, origin: string): WebAuthnAssertionJson {
    if (this.counterMode === 'increment') this.count += 1;
    const clientDataJSON = Buffer.from(
      JSON.stringify({ type: 'webauthn.get', challenge: options.challenge, origin, crossOrigin: false }),
    );
    const authData = Buffer.concat([
      sha256(options.rpId),
      Buffer.from([this.flags()]),
      counterBytes(this.count),
    ]);
    const signature = sign('sha256', Buffer.concat([authData, sha256(clientDataJSON)]), this.privateKey);
    return {
      id: this.credentialIdB64u,
      rawId: this.credentialIdB64u,
      type: 'public-key',
      response: {
        clientDataJSON: clientDataJSON.toString('base64url'),
        authenticatorData: authData.toString('base64url'),
        signature: signature.toString('base64url'),
        ...(this.userHandle === undefined ? {} : { userHandle: this.userHandle.toString('base64url') }),
      },
      authenticatorAttachment: 'cross-platform',
      clientExtensionResults: {},
    };
  }
}
