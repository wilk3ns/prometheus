import { createHash, createHmac, randomBytes, randomInt, scrypt, timingSafeEqual } from 'node:crypto';

/**
 * Identity secrets & primitives. Peppers come from SecretsPort at composition time and never leave this object.
 *  - `emailHmac` / `anchorHmac` / `ipHash`: HMAC-SHA256 under separate peppers (no plain email / IP in lookups);
 *  - OTP: 6 CSPRNG digits, stored as scrypt (N=2^14, r=8, p=1, 16-byte salt), verified in constant time;
 *  - opaque tokens (refresh, magic link, telegram link): 256-bit CSPRNG, base64url, stored as SHA-256.
 */
export interface IdentityPeppers {
  readonly email: string;
  readonly anchor: string;
  readonly ip: string;
}

const SCRYPT = { N: 16_384, r: 8, p: 1, keylen: 32 } as const;

function scryptAsync(secret: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(secret, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p }, (err, key) =>
      err ? reject(err) : resolve(key),
    );
  });
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Constant-time comparison of two equal-format hex digests. */
export function hexEquals(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

export class IdentityCrypto {
  constructor(private readonly peppers: IdentityPeppers) {
    for (const name of ['email', 'anchor', 'ip'] as const) {
      if (peppers[name].length < 32) throw new RangeError(`identity pepper '${name}' is too short`);
    }
  }

  private hmac(pepper: string, value: string): string {
    return createHmac('sha256', pepper).update(value, 'utf8').digest('hex');
  }

  emailHmac(canonicalEmail: string): string {
    return this.hmac(this.peppers.email, canonicalEmail);
  }

  /** Anchor of the FIRST verified identity: `g:<sub>`, `a:<sub>` or `e:<canonical email>` (immutable). */
  anchorHmac(kind: 'g' | 'a' | 'e', value: string): string {
    return this.hmac(this.peppers.anchor, `${kind}:${value}`);
  }

  ipHash(ip: string): string {
    return this.hmac(this.peppers.ip, ip);
  }

  newOtp(): string {
    return String(randomInt(0, 1_000_000)).padStart(6, '0');
  }

  async hashOtp(otp: string): Promise<string> {
    const salt = randomBytes(16);
    const key = await scryptAsync(otp, salt);
    return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64url')}$${key.toString('base64url')}`;
  }

  async verifyOtp(otp: string, encoded: string): Promise<boolean> {
    const parts = encoded.split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const salt = Buffer.from(parts[4] ?? '', 'base64url');
    const expected = Buffer.from(parts[5] ?? '', 'base64url');
    const actual = await scryptAsync(otp, salt);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  /**
   * HIGH-4: a non-reversible reference to an internal id for keys that outlive the row (budget / rate-limit keys):
   * meaningless once the account is deleted.
   */
  opaqueRef(namespace: string, value: string): string {
    return this.hmac(this.peppers.ip, `${namespace}|${value}`).slice(0, 32);
  }

  /** 256-bit opaque token (43 base64url chars). */
  newToken(): string {
    return randomBytes(32).toString('base64url');
  }
}
