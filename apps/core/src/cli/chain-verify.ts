#!/usr/bin/env node
import { loadCoreConfig } from '@prometheus/config/dev';
import { connectAs } from '@prometheus/db';
import { FileSecretsAdapter } from '@prometheus/infra-adapters/local';
import { FieldDigester, KyselyComplianceStore, verifyComplianceChains } from '../modules/compliance/index.js';

/**
 * `pnpm --filter @prometheus/core chain-verify` (ENG-T4 §1 `cli/chain-verify.ts`, local profile): verifies both
 * `compliance.*` keyed-digest SHA-256 chains as app_core (SELECT only) — link order from the genesis hash, every
 * record hash, every non-redacted column against its keyed digest, and the stored chain head. Prints one JSON report
 * per table; exit code 0 only when both chains verify (before AND after any GDPR redaction).
 */
async function main(): Promise<void> {
  const config = loadCoreConfig(process.env);
  const secrets = new FileSecretsAdapter(config.secretsDir);
  const db = await connectAs('app_core', {
    ...config.postgres,
    password: await secrets.getSecret('app_core_db_password'),
    applicationName: 'chain-verify',
    maxConnections: 2,
  });
  try {
    const digester = new FieldDigester(await secrets.getSecret('compliance_digest_key'));
    const reports = await verifyComplianceChains(new KyselyComplianceStore(db, digester), digester);
    for (const r of reports) console.log(JSON.stringify(r));
    process.exitCode = reports.every((r) => r.ok) ? 0 : 1;
  } finally {
    await db.destroy();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? `${error.name}: ${error.message}` : error);
  process.exitCode = 1;
});
