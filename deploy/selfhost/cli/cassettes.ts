import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { SelfhostError } from './errors.js';

/**
 * R1 early read (A1 H-1): the rehearsal answers the counselor and the document checks from recorded model cassettes mounted read-only into core. A cassette that was edited, added or removed after review
 * would change what a "rehearsal" says without any diff anyone reads, so `up` compares every file under `cassettes/` with the committed list `deploy/selfhost/cassettes.sha256` before it starts a
 * rehearsal. The list has the `sha256sum` shape, one `<hex>  <path relative to cassettes/, with />` per line, sorted by path. `pnpm selfhost:cassettes` rewrites it after a person reviewed the change.
 */
export interface CassetteDifference {
  readonly path: string;
  readonly kind: 'changed' | 'added' | 'missing';
}

function filesUnder(root: string, relative = ''): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(root, relative), { withFileTypes: true })) {
    const child = relative === '' ? entry.name : `${relative}/${entry.name}`;
    if (entry.isDirectory()) out.push(...filesUnder(root, child));
    else if (entry.isFile()) out.push(child);
  }
  return out.sort();
}

/** The list for a directory, in the committed format. */
export function cassetteList(dir: string): string {
  return filesUnder(dir)
    .map(
      (path) =>
        `${createHash('sha256')
          .update(readFileSync(join(dir, path)))
          .digest('hex')}  ${path}\n`,
    )
    .join('');
}

function parse(text: string): Map<string, string> {
  const listed = new Map<string, string>();
  for (const line of text.split('\n')) {
    if (line === '') continue;
    const match = /^([0-9a-f]{64}) {2}(\S.*)$/.exec(line);
    if (match?.[1] === undefined || match[2] === undefined)
      throw new SelfhostError(
        'CASSETTE_HASH_MISMATCH',
        'The recorded-answer list (cassettes.sha256) is not readable.',
        'Restore deploy/selfhost/cassettes.sha256 from git. Nothing was started.',
      );
    listed.set(match[2], match[1]);
  }
  return listed;
}

/** Pure: what differs between the committed list and the directory. */
export function cassetteDifferences(listText: string, dir: string): CassetteDifference[] {
  const listed = parse(listText);
  const actual = parse(cassetteList(dir));
  const out: CassetteDifference[] = [];
  for (const [path, hash] of actual) {
    const was = listed.get(path);
    if (was === undefined) out.push({ path, kind: 'added' });
    else if (was !== hash) out.push({ path, kind: 'changed' });
  }
  for (const path of listed.keys()) if (!actual.has(path)) out.push({ path, kind: 'missing' });
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/** Refuses (exit 5) when the directory is not exactly what was reviewed. */
export function assertCassettesIntact(dir: string, listFile: string): void {
  if (!existsSync(listFile))
    throw new SelfhostError(
      'CASSETTE_HASH_MISMATCH',
      'The recorded-answer list (deploy/selfhost/cassettes.sha256) is missing.',
      'Restore it from git. Nothing was started.',
    );
  const differences = cassetteDifferences(readFileSync(listFile, 'utf8'), dir);
  if (differences.length > 0)
    throw new SelfhostError(
      'CASSETTE_HASH_MISMATCH',
      `The recorded answers the rehearsal would play differ from the reviewed list in ${String(differences.length)} file${differences.length === 1 ? '' : 's'}.`,
      'Restore src/cassettes from git. If you changed them on purpose, review the change, then run pnpm selfhost:cassettes to record the new list. Nothing was started.',
      differences.map((d) => `${d.kind}: ${d.path}`),
    );
}
