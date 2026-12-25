import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * [ENG-T8 P17.0][guardrails: docs/06 secrets handling] no script of the stack hands a secret to a program as an argument. The list of processes shows it, and a value that begins with `-` is read as an
 * option. A secret goes in on standard input, in a mounted file, or in the environment of a command of a shell. Test files are not read here: their secrets protect nothing.
 */
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SECRET = String.raw`\w*(?:PASSWORD|SECRET|TOKEN|API_KEY|ACCESS_KEY)\w*`;

const RULES: readonly (readonly [string, RegExp])[] = [
  // `--password x`, `--secret-key=x`, `'--requirepass', x`; `--passphrase-file` names a file
  [
    'an option that carries a secret',
    /--(?:requirepass|pass(?:word|wd)?|secret(?:-key)?|access-key|api-key|token)(?:=|['"`]?[ \t]*,\s*|[ \t]+)['"`]?[\w$]/,
  ],
  ['valkey-cli -a', /\b(?:valkey|redis)-cli\b[^\n|]*[ '"]-a[ '",]/],
  ['mc alias set with the credential', /\balias set \S+ \S+[ \t]+(?![|&;>)]|\d?>)["'$\w]/],
  ['mc admin user add with the credential', /\badmin user add \S+ \S+[ \t]+(?![|&;>)]|\d?>)["'$\w]/],
  ['openssl pass:', /-pass(?:in|out)?[ '",]+pass:/],
  [
    'docker -e with the value',
    new RegExp(String.raw`(?:-e|--env)(?:=|['"\`]?[ \t]*,\s*|[ \t]+)['"\`]?${SECRET}=["']?[^\s'"\`]`),
  ],
];

const withoutComments = (text: string): string =>
  text
    .split(/\r?\n/)
    .filter((line) => !/^\s*(?:\/\/|#|\/?\*)/.test(line))
    .join('\n');
const found = (text: string): string[] =>
  RULES.filter(([, pattern]) => pattern.test(withoutComments(text))).map(([name]) => name);

/** Scripts by extension: an env file is never opened. */
const scripts = ['deploy', 'scripts'].flatMap((dir) =>
  readdirSync(`${ROOT}${dir}`, { recursive: true, encoding: 'utf8' })
    .map((file) => `${dir}/${file.replaceAll('\\', '/')}`)
    .filter((file) => /(?:\.(?:sh|mjs|ts|ya?ml)|\/Dockerfile)$/.test(file))
    .filter((file) => !/(?:^|\/)(?:node_modules|dist|test|\.[^/]*)\/|\/\.[^/]*$|\.test\.\w+$/.test(file)),
);

describe('[ENG-T8 P17.0] secrets and command lines', () => {
  it('no script of the stack passes a secret as an argument', () => {
    for (const expected of [
      'deploy/compose/compose.yaml',
      'deploy/selfhost/compose.yaml',
      'deploy/selfhost/config/minio-init.sh',
      'deploy/selfhost/cli/secret.ts',
      'scripts/init-local-secrets.mjs',
    ])
      expect(scripts).toContain(expected);
    const hits = scripts.flatMap((file) =>
      found(readFileSync(`${ROOT}${file}`, 'utf8')).map((rule) => `${file}: ${rule}`),
    );
    expect(hits).toEqual([]);
  });

  it.each([
    ['an option that carries a secret', 'valkey-server --requirepass "$pw"'],
    ['an option that carries a secret', "command: [valkey-server, '--requirepass', hunter2]"],
    ['an option that carries a secret', 'tool --secret-key=$KEY'],
    ['valkey-cli -a', 'valkey-cli --tls -a "$pw" ping'],
    [
      'mc alias set with the credential',
      'mc alias set local http://minio:9000 "$USER" "$PASSWORD" >/dev/null',
    ],
    ['mc admin user add with the credential', 'mc admin user add local "$S3_APP_USER" "$S3_APP_SECRET" &&'],
    ['openssl pass:', 'openssl enc -aes-256-cbc -pass pass:$pw'],
    ['docker -e with the value', "docker(['exec', '-e', `PGPASSWORD=${password}`, 'pg'])"],
    ['docker -e with the value', 'docker exec -e PGPASSWORD="$PW" pg psql'],
  ])('CONTROL: %s is found in `%s`', (rule, line) => {
    expect(found(line)).toContain(rule);
  });

  it.each([
    `printf '%s\\n%s\\n' "$u" "$p" | mc alias set local http://minio:9000 >/dev/null || exit 1`,
    `printf '%s\\n' "$S3_APP_SECRET" | mc admin user add local "$S3_APP_USER" && true`,
    'REDISCLI_AUTH="$(cat /run/secrets/valkey_password)" valkey-cli --tls ping',
    'pnpm selfhost:backup --out x --passphrase-file y',
    "docker(['exec', '-e', 'PGPASSWORD', 'pg'])",
    '# mc alias set root https://minio:9000 "$user" "$password"',
  ])('CONTROL: `%s` is not', (line) => {
    expect(found(line)).toEqual([]);
  });
});
