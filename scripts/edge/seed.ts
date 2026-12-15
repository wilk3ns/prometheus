/**
 * `pnpm e2e:seed` (ENG-T7 M-D1 item 5): seeds the local scenario the browser journeys start from, through the REAL surfaces only:
 * the email-OTP sign-in (Mailpit), the Profile Gate, and a voice intake completed by the signed post-call webhook, which is exactly the
 * path ElevenLabs takes. It never writes to the database and never touches `/api/v1/dev/*`. The seed is a tool of the local profile: it refuses any
 * other INFRA_PROFILE and any core that is not on loopback, and it lives in scripts/, so no production build or image ever contains it.
 *
 * Scenario `student-matched`: one AZ applicant (Latin name, DOB 2000-01-01, an adult: the minor-notice path is the journey's, not the seed's), terms + non-EU consents recorded, a finished BACHELOR_ATTESTAT
 * intake with persisted matches. Sign in as that email on app.prometheusedu.localhost: the one-time code arrives in Mailpit (MAILPIT_HTTP_URL).
 *
 *   needs: the stack (`pnpm stack:up`), a built core running on CORE_HTTP_PORT (default 8787) against a database you own (set PG_DATABASE),
 *          local secrets (`pnpm secrets:init-local`), the built wiki-curator (`pnpm build`) and PROMETHEUS_VAULT_DIR (the vault's engineering/fixtures).
 *   pnpm e2e:seed [--email <address>] [--out <file.json>]
 */
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import {
  BASE,
  MAILPIT,
  ROOT,
  StepFailed,
  check,
  completeProfile,
  expectStatus,
  log,
  run,
  setSmokeTag,
  signIn,
  step,
  voiceIntake,
} from '../../tests/e2e/support/smoke-kit.js';
import { GOLDEN_FILES, goldenPath, seedPath } from '../../tests/e2e/test/support/golden.js';

const CURATOR_CLI = `${ROOT}apps/wiki-curator/dist/cli.js`;

setSmokeTag('seed');

function option(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? undefined : process.argv[at + 1];
}

async function main(): Promise<void> {
  if (process.env['INFRA_PROFILE'] !== 'local')
    throw new StepFailed('the seed runs on INFRA_PROFILE=local only');
  if (new URL(BASE).hostname !== '127.0.0.1')
    throw new StepFailed(`the seed talks to a loopback core only, not ${BASE}`);

  await step('the core answers /healthz', async () => {
    const health = await fetch(`${BASE}/healthz`).catch(() => undefined);
    check(
      health?.ok === true,
      `no core on ${BASE}: build and start it (pnpm --filter @prometheus/core build && start)`,
    );
  });

  // the Wiki the matches come from: the wiki-curator's own `seed` + `import-golden` commands (idempotent; PROMETHEUS_VAULT_DIR names the vault's fixtures)
  await step('catalogue: allowlist seed + golden records through the wiki-curator CLI', () => {
    run(process.execPath, [CURATOR_CLI, 'seed', '--file', seedPath()]);
    for (const file of GOLDEN_FILES)
      run(process.execPath, [CURATOR_CLI, 'import-golden', '--file', goldenPath(file)]);
  });

  const email = option('email') ?? `seed.student.${randomUUID().slice(0, 8)}@example.test`;
  const student = await step('sign in with the email one-time code', () =>
    signIn('seed', '203.0.113.7', email),
  );
  await step('Profile Gate: identity + consents', async () => {
    expectStatus(
      await completeProfile(student, { fullNameLatin: 'Aysel Mammadova', dob: '2000-01-01' }),
      200,
      'profile completion',
    );
  });
  const matches = await step('voice intake (signed post-call) -> persisted matches', () =>
    voiceIntake(student, 'BACHELOR_ATTESTAT'),
  );
  check(matches.length > 0, 'the seeded intake produced no matches');

  const scenario = {
    scenario: 'student-matched',
    email: student.email,
    applicant_id: student.applicantId,
    persona: 'BACHELOR_ATTESTAT',
    match_count: matches.length,
    sign_in: { origin: 'app', mailbox: MAILPIT },
  };
  const out = option('out');
  if (out !== undefined) writeFileSync(out, `${JSON.stringify(scenario, null, 2)}\n`);
  log(`seeded ${JSON.stringify(scenario)}`);
  console.log(JSON.stringify(scenario));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
