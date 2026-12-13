import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ESLint, Linter } from 'eslint';
import { afterAll, describe, expect, it, vi } from 'vitest';

// layers 2 and 3 run ESLint and walk the whole repository: the default 5 s is a load-dependent flake
vi.setConfig({ testTimeout: 120_000 });

/**
 * [T6-M-A2][TC-19 F-26] the three-layer ban of the Telegram file-download method, and the confinement of the Bot API host. Layer 1 (the closed
 * BotMethod union) is proven in `telegram-bot-api.test.ts`; this file proves layers 2 (ESLint) and 3 (the fitness script over src and dist) CAN
 * FAIL. The banned strings are assembled at run time so that this very file passes both bans.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const DOWNLOAD = ['get', 'File'].join('');
const DOWNLOAD_PATH = ['/file', '/bot'].join('');
const HOST = ['api', 'telegram', 'org'].join('.');

interface Violation {
  readonly file: string;
  readonly rule: 'download' | 'host';
}
interface Fitness {
  scan(root: string): Violation[];
}
const fitness = (await import(
  pathToFileURL(join(ROOT, 'scripts', 'fitness', `telegram-no-${DOWNLOAD.toLowerCase()}.mjs`)).href
)) as Fitness;

const eslint = new ESLint({ cwd: ROOT });
async function rulesFor(file: string): Promise<unknown> {
  const config = (await eslint.calculateConfigForFile(file)) as { rules?: Record<string, unknown> };
  return config.rules?.['no-restricted-syntax'];
}
/** The normalised severity of a rule setting (0 off, 2 error); an `off` override keeps the options of the block it overrides. */
const severity = (setting: unknown): unknown => (Array.isArray(setting) ? (setting[0] as unknown) : setting);

async function lint(file: string, code: string): Promise<string[]> {
  const rule = await rulesFor(file);
  return new Linter()
    .verify(code, [{ files: ['**/*.js'], rules: { 'no-restricted-syntax': rule as never } }], 'probe.js')
    .map((m) => m.message);
}

describe('[T6-M-A2][F-26] layer 2: the ESLint literal rule', () => {
  const SRC_FILE = 'apps/core/src/modules/msg/app/probe.ts';

  it('CONTROL: innocent code passes in every scope', async () => {
    for (const file of [SRC_FILE, 'packages/infra-adapters/telegram/probe.ts', 'apps/core/test/probe.ts'])
      expect(await lint(file, "const method = 'sendMessage'; const url = `/bot${1}/${method}`;")).toEqual([]);
  });

  it.each([
    ['a string literal naming the method', `const m = '${DOWNLOAD}';`],
    ['a string literal naming it in another case', `const m = '${DOWNLOAD.toLowerCase()}';`],
    ['the download path in a string', `const p = 'https://x.test${DOWNLOAD_PATH}123/file.jpg';`],
    ['the download path in a template literal', `const p = \`https://x.test\${1}${DOWNLOAD_PATH}\${2}\`;`],
    ['a template literal naming the method', `const m = \`${DOWNLOAD}\`;`],
    ['a member call', `bot.${DOWNLOAD}(fileId);`],
    ['a declared function', `function ${DOWNLOAD}() {}`],
  ])('%s is refused in source, tests and the adapter alike', async (_name, code) => {
    for (const file of [SRC_FILE, 'packages/infra-adapters/telegram/probe.ts', 'apps/core/test/probe.ts']) {
      const messages = await lint(file, code);
      expect(messages.length, `${file}: ${code}`).toBeGreaterThan(0);
      expect(messages[0]).toMatch(/Telegram file-download/);
    }
  });

  it('the Bot API host is refused everywhere except packages/infra-adapters/telegram/', async () => {
    const code = `const u = 'https://${HOST}/bot';`;
    const template = `const u = \`https://${HOST}/\${1}\`;`;
    for (const file of [
      SRC_FILE,
      'apps/core/test/probe.ts',
      'packages/infra-adapters/mail/probe.ts',
      'packages/infra-adapters/test/probe.ts',
    ])
      for (const c of [code, template]) expect((await lint(file, c)).join()).toMatch(/Bot API host/);
    // CONTROL: the adapter folder may name the host ...
    expect(await lint('packages/infra-adapters/telegram/probe.ts', code)).toEqual([]);
    // ... but the download ban still applies there
    expect(
      (await lint('packages/infra-adapters/telegram/probe.ts', `const m = '${DOWNLOAD}';`)).length,
    ).toBeGreaterThan(0);
  });

  it('test/fixtures/telegram/** is the one exempt place (the failing controls live there)', async () => {
    expect(severity(await rulesFor('apps/core/test/fixtures/telegram/probe.ts'))).toBe(0);
    expect(severity(await rulesFor('packages/infra-adapters/test/fixtures/telegram/probe.ts'))).toBe(0);
    // CONTROL: a sibling fixture folder is not exempt
    expect(severity(await rulesFor('apps/core/test/fixtures/probe.ts'))).toBe(2);
  });
});

describe('[T6-M-A2][F-26] layer 3: the fitness script over src and dist', () => {
  const made: string[] = [];
  afterAll(() => {
    for (const dir of made) rmSync(dir, { recursive: true, force: true });
  });
  function tree(files: Readonly<Record<string, string>>): string {
    const root = mkdtempSync(join(tmpdir(), 'tg-fitness-'));
    made.push(root);
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    return root;
  }

  it('CONTROL: a clean tree (the adapter naming the host, a fixture holding a banned string) has 0 violations', () => {
    const root = tree({
      'apps/core/src/a.ts': "export const a = 'sendMessage';\n",
      'packages/infra-adapters/telegram/bot-api.ts': `const o = 'https://${HOST}';\n`,
      'packages/infra-adapters/dist/telegram/bot-api.js': `const o = 'https://${HOST}';\n`,
      'apps/core/test/fixtures/telegram/banned.ts': `export const m = '${DOWNLOAD}';\n`,
      'apps/core/node_modules/vendor/index.js': `exports.${DOWNLOAD} = 1;\n`,
    });
    expect(fitness.scan(root)).toEqual([]);
  });

  it('the method name or the download path anywhere in src, tests, comments or built dist is a violation', () => {
    const root = tree({
      'apps/core/src/modules/x.ts': `bot.${DOWNLOAD}(id);\n`,
      'packages/ai/src/y.ts': `// see ${DOWNLOAD_PATH}\n`,
      'packages/infra-adapters/dist/telegram/bot-api.js': `fetch('${DOWNLOAD_PATH}1');\n`,
      'apps/core/dist/server.js': `const m = '${DOWNLOAD.toUpperCase()}';\n`,
      'apps/core/test/z.test.ts': `// ${DOWNLOAD}\n`,
    });
    expect(fitness.scan(root).sort((a, b) => a.file.localeCompare(b.file))).toEqual([
      { file: 'apps/core/dist/server.js', rule: 'download' },
      { file: 'apps/core/src/modules/x.ts', rule: 'download' },
      { file: 'apps/core/test/z.test.ts', rule: 'download' },
      { file: 'packages/ai/src/y.ts', rule: 'download' },
      { file: 'packages/infra-adapters/dist/telegram/bot-api.js', rule: 'download' },
    ]);
  });

  it('matches the method name as a whole identifier: a longer one built on it (the V8 CallSite file-name getter) does not trip, the method still does', () => {
    const root = tree({
      // V8's CallSite API, as bundled by `depd` into the Astro server build (T7 M-0.0)
      'apps/web-public/dist/server/entry.mjs': `var file = callSite.${DOWNLOAD}Name() || '<anonymous>';\n`,
      'apps/core/src/stack.ts': `export const f = (s: NodeJS.CallSite) => s.${DOWNLOAD}Name();\n`,
      'apps/core/src/still-banned.ts': `bot.${DOWNLOAD}(id); const n = cs.${DOWNLOAD}Name();\n`,
      'apps/core/dist/still-banned.js': `api["${DOWNLOAD.toUpperCase()}"](id);\n`,
    });
    expect(fitness.scan(root).sort((a, b) => a.file.localeCompare(b.file))).toEqual([
      { file: 'apps/core/dist/still-banned.js', rule: 'download' },
      { file: 'apps/core/src/still-banned.ts', rule: 'download' },
    ]);
  });

  it('the Bot API host outside the adapter folder (source or dist) is a violation', () => {
    const root = tree({
      'apps/core/src/h.ts': `const u = '${HOST}';\n`,
      'packages/infra-adapters/mail/m.ts': `const u = '${HOST}';\n`,
      'packages/infra-adapters/dist/mail/m.js': `const u = '${HOST}';\n`,
      'packages/infra-adapters/telegram/ok.ts': `const u = '${HOST}';\n`,
    });
    expect(
      fitness
        .scan(root)
        .map((v) => `${v.rule}:${v.file}`)
        .sort(),
    ).toEqual([
      'host:apps/core/src/h.ts',
      'host:packages/infra-adapters/dist/mail/m.js',
      'host:packages/infra-adapters/mail/m.ts',
    ]);
  });

  it('the real repository (source and whatever is built) has 0 violations', () => {
    expect(fitness.scan(ROOT)).toEqual([]);
  });
});
