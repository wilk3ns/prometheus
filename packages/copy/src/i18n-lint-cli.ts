#!/usr/bin/env node
import { COPY_U1 } from './generated/copy-u1.generated.js';
import { i18nLint } from './i18n-lint.js';

/** `pnpm --filter @prometheus/copy i18n-lint`: exits 1 on any parity / integrity issue. */
const issues = i18nLint();
const keys = Object.keys(COPY_U1.entries).length;
if (issues.length > 0) {
  for (const i of issues) console.error(`i18n-lint: ${i.key}: ${i.problem}`);
  console.error(`i18n-lint FAILED: ${issues.length} issue(s) across ${keys} keys`);
  process.exitCode = 1;
} else {
  console.log(`i18n-lint OK: ${keys} keys x 3 locales (az/ru/en), 100% parity, hashes intact`);
}
