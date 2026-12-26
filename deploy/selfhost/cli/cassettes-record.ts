// `pnpm selfhost:cassettes`: records the hash list of src/cassettes AFTER a person reviewed what changed there (A1 H-1). `up` then accepts exactly these files for a rehearsal.
import { writeFileSync } from 'node:fs';
import { cassetteList } from './cassettes.js';
import { CASSETTES_DIR, CASSETTES_LIST } from './layout.js';

const list = cassetteList(CASSETTES_DIR);
writeFileSync(CASSETTES_LIST, list);
console.log(
  `Recorded ${String(list.split('\n').length - 1)} cassette hashes in deploy/selfhost/cassettes.sha256. Review the git diff before you commit it.`,
);
