// `tsc` emits the components' JavaScript into dist/ but not the CSS Modules they import: copy every src/**/*.module.css next to its
// compiled module so the built entry (the non-`@prometheus/source` export condition) resolves the same files the source entry does.
import { copyFileSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(root, 'src');
const dist = join(root, 'dist');

for (const entry of readdirSync(src, { recursive: true })) {
  const file = String(entry);
  if (!file.endsWith('.module.css')) continue;
  mkdirSync(dirname(join(dist, file)), { recursive: true });
  copyFileSync(join(src, file), join(dist, file));
}
