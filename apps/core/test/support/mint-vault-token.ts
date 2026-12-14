import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { sha256Hex } from '@prometheus/kernel';
import { adminSql } from '@prometheus/db/testing';

/**
 * TEST ONLY (never imported by `src/`, never in a production build): mints a REAL vault upload deep-link token for an applicant of a scratch database, the same row the Telegram media reply writes
 * (`msg.vault_upload_deeplink`: the SHA-256 of a 43-character base64url token, valid 15 minutes, single use). The browser opens `<app origin>/#t=<token>` and the app redeems it with
 * `POST /api/v1/vault/upload-links/redeem`.
 *
 * It reaches the database through `adminSql`, which refuses production, a remote host and any database not named `*_it`; the database comes from `PG_DATABASE` and the CLI REFUSES to run without it
 * (the helper's own default is the shared integration database).
 *
 * CLI: `PG_DATABASE=<scratch>_it node apps/core/test/support/mint-vault-token.ts <applicant-uuid> [app-origin]` prints the token, or the full URL when an origin is given.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function mintVaultToken(applicantId: string): string {
  if (!UUID.test(applicantId)) throw new Error('mintVaultToken: the applicant id must be a lower-case uuid');
  const token = randomBytes(32).toString('base64url');
  const inserted = adminSql(
    `INSERT INTO msg.vault_upload_deeplink (token_hash, applicant_id, created_at, expires_at)
     SELECT '${sha256Hex(token)}', id, now(), now() + interval '15 minutes' FROM identity.applicant WHERE id = '${applicantId}'
     RETURNING 1`,
  );
  if (inserted !== '1') throw new Error('mintVaultToken: no such applicant in this database');
  return token;
}

/** The URL a journey opens: the token travels in the FRAGMENT only, never in a path or a query. */
export const vaultTokenUrl = (appOrigin: string, token: string): string => `${appOrigin}/#t=${token}`;

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  const [applicantId, appOrigin] = process.argv.slice(2);
  if (process.env['PG_DATABASE'] === undefined || applicantId === undefined) {
    process.stderr.write(
      'usage: PG_DATABASE=<scratch>_it node apps/core/test/support/mint-vault-token.ts <applicant-uuid> [app-origin]\n',
    );
    process.exit(2);
  }
  const token = mintVaultToken(applicantId);
  process.stdout.write(`${appOrigin === undefined ? token : vaultTokenUrl(appOrigin, token)}\n`);
}
