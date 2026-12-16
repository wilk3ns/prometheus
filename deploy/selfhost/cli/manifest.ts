import { VOLUME_OWNERS } from './owners.js';

/**
 * What the inspector container saw on the volumes (names, modes, owners, hash prefixes and certificate dates; never a value) and the pure rules that judge it. Everything here is data in, answer out:
 * the same functions serve `init` (resume and repair), `up` (refuse a tampered or expired deployment) and `status`.
 */
export interface SeenFile {
  readonly mode: string;
  readonly owner: string;
  /** `NOHASH` for the private keys of the authorities. */
  readonly hash: string;
}
export interface SeenDirectory {
  readonly mode: string;
  readonly owner: string;
}
export interface SeenCertificate {
  /** Epoch seconds. */
  readonly notAfter: number;
  readonly commonName: string;
}
export interface Inspected {
  readonly files: ReadonlyMap<string, SeenFile>;
  readonly directories: ReadonlyMap<string, SeenDirectory>;
  readonly certificates: ReadonlyMap<string, SeenCertificate>;
}

/** The inspector prints `F|`, `D|` and `C|` lines (see `container/inspect.sh`); anything else is ignored (a Docker notice). */
export function parseInspect(output: string): Inspected {
  const files = new Map<string, SeenFile>();
  const directories = new Map<string, SeenDirectory>();
  const certificates = new Map<string, SeenCertificate>();
  for (const line of output.split(/\r?\n/)) {
    const parts = line.trim().split('|');
    if (parts[0] === 'F' && parts.length === 5)
      files.set(parts[1] ?? '', { mode: parts[2] ?? '', owner: parts[3] ?? '', hash: parts[4] ?? '' });
    else if (parts[0] === 'D' && parts.length === 4)
      directories.set(parts[1] ?? '', { mode: parts[2] ?? '', owner: parts[3] ?? '' });
    else if (parts[0] === 'C' && parts.length === 4)
      certificates.set(parts[1] ?? '', { notAfter: Number(parts[2]), commonName: parts[3] ?? '' });
  }
  return { files, directories, certificates };
}

/** Files whose content is the certificate authority's or a leaf's: judged by the certificate rules (valid, signed, matching), not by a recorded hash, because a renewal legitimately replaces them. */
const ISSUED =
  /(^|\/)(http_tls_(cert_pem|key_pem)|server\.(crt|key)|tls\.(crt|key)|certs\/(public\.crt|private\.key)|edge_tls_(cert|key)\.pem)$/;

export const isIssuedFile = (path: string): boolean =>
  ISSUED.test(path) || path.startsWith('pki_public/') || path.startsWith('init_state/pki/');

const volumeOf = (path: string): string => path.split('/')[0] ?? '';

/** The mode and owner a file MUST have, by the volume it is in. `undefined` for a path that is not ours to judge (a stray). */
export function expectedPermissions(path: string): { mode: string; owner: string } | undefined {
  const volume = volumeOf(path);
  const owner = VOLUME_OWNERS[volume];
  if (owner !== undefined) return { mode: '400', owner: `${String(owner.uid)}:${String(owner.gid)}` };
  if (volume === 'pki_public') return { mode: '444', owner: '0:0' };
  if (volume === 'init_state') return { mode: path.endsWith('.key') ? '400' : '444', owner: '0:0' };
  return undefined;
}

/** Only secret volumes, the public certificates and the authorities are part of the manifest (the data volumes and Caddy's own state are not). */
export const inManifest = (path: string): boolean => expectedPermissions(path) !== undefined;

/** The recorded manifest: path to content hash (`null` for an issued file). Sorted, so two identical states serialise identically. */
export function buildManifest(seen: Inspected): Record<string, string | null> {
  const entries = [...seen.files]
    .filter(([path]) => inManifest(path))
    .map(([path, file]): [string, string | null] => [path, isIssuedFile(path) ? null : file.hash])
    .sort(([a], [b]) => a.localeCompare(b));
  return Object.fromEntries(entries);
}

export interface ManifestFindings {
  /** Recorded files that are no longer there. */
  readonly missing: readonly string[];
  /** Files whose content differs from the recorded hash: a secret was changed behind the tool's back. */
  readonly contentChanged: readonly string[];
  /** Files or directories with a wrong owner or mode (they can be put right without touching content). */
  readonly permissionsWrong: readonly string[];
  /** Files in a secret volume that init never wrote. */
  readonly unexpected: readonly string[];
}

export function judgeManifest(
  manifest: Readonly<Record<string, string | null>>,
  seen: Inspected,
): ManifestFindings {
  const missing: string[] = [];
  const contentChanged: string[] = [];
  const permissionsWrong: string[] = [];
  for (const [path, recorded] of Object.entries(manifest)) {
    const file = seen.files.get(path);
    if (file === undefined) {
      missing.push(path);
      continue;
    }
    if (recorded !== null && file.hash !== recorded) contentChanged.push(path);
  }
  for (const [path, file] of seen.files) {
    const expected = expectedPermissions(path);
    if (expected === undefined) continue;
    if (file.mode !== expected.mode || file.owner !== expected.owner) permissionsWrong.push(path);
  }
  for (const [path, directory] of seen.directories) {
    const owner = VOLUME_OWNERS[volumeOf(path)];
    if (owner === undefined) continue;
    if (directory.mode !== '500' || directory.owner !== `${String(owner.uid)}:${String(owner.gid)}`)
      permissionsWrong.push(`${path}/`);
  }
  const unexpected = [...seen.files.keys()].filter((path) => inManifest(path) && !(path in manifest));
  return { missing, contentChanged, permissionsWrong, unexpected };
}

/** The days left on a certificate (negative when expired). */
export function daysLeft(notAfterEpoch: number, nowMs: number): number {
  return Math.floor((notAfterEpoch * 1000 - nowMs) / 86_400_000);
}

export interface ExpiryReport {
  readonly expired: readonly string[];
  readonly expiring: readonly { path: string; days: number }[];
  readonly soonest: { path: string; days: number } | undefined;
}

export const EXPIRY_WARNING_DAYS = 30;

export function reportExpiry(seen: Inspected, nowMs: number): ExpiryReport {
  const all = [...seen.certificates].map(([path, certificate]) => ({
    path,
    days: daysLeft(certificate.notAfter, nowMs),
  }));
  all.sort((a, b) => a.days - b.days);
  return {
    expired: all.filter((c) => c.days < 0).map((c) => c.path),
    expiring: all.filter((c) => c.days >= 0 && c.days < EXPIRY_WARNING_DAYS),
    soonest: all[0],
  };
}
