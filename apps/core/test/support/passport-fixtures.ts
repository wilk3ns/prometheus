import { checkDigit } from '../../src/modules/vault/domain/mrz.js';

/** Test-only TD3 builder (the production verifier is checked against an independent oracle in `t5-mc-mrz.test.ts`). */
const pad = (s: string, n: number): string => s + '<'.repeat(n - s.length);

export interface Td3Spec {
  readonly issuer?: string;
  readonly surname: string;
  readonly given: string;
  readonly documentNumber: string;
  /** `YYMMDD` */
  readonly dob: string;
  /** `YYMMDD` */
  readonly expiry: string;
}

export function td3Lines(spec: Td3Spec): string[] {
  const issuer = spec.issuer ?? 'AZE';
  const doc = pad(spec.documentNumber, 9);
  const personal = '<'.repeat(14);
  const body = `${doc}${checkDigit(doc)}${issuer}${spec.dob}${checkDigit(spec.dob)}M${spec.expiry}${checkDigit(spec.expiry)}${personal}<`;
  const composite = checkDigit(body.slice(0, 10) + body.slice(13, 20) + body.slice(21, 43));
  return [pad(`P<${issuer}${spec.surname}<<${spec.given.replace(/ /g, '<')}`, 44), `${body}${composite}`];
}

export const GOOD = {
  surname: 'MAMMADOV',
  given: 'ELCHIN',
  documentNumber: 'C12345678',
  dob: '990504',
  expiry: '320101',
} as const;
