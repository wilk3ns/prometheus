import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * [P5b-4a ruling 2] No plain-HTTP switch exists in a production entry. The three production entries (core, ops-api, web-ssr) get their listener only from `productionListener` (TLS only, one bind
 * address); none of them names the plain transport, opens a `node:http` server of its own, or reads a variable that would choose between the two. CONTROL: the dev entry (`server.ts`) does use `plainHttp`,
 * so the scan measures what it claims to.
 */
const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
const SSR = join(SRC, '..', '..', 'web-ssr', 'src');
const read = (path: string): string => readFileSync(path, 'utf8');

const production = [
  ['core', join(SRC, 'server-prod.ts')],
  ['ops-api', join(SRC, 'ops-server-prod.ts')],
  ['web-ssr', join(SSR, 'main.ts')],
] as const;

describe('[P5b-4a] production entries never speak plain HTTP', () => {
  it.each(production)(
    '%s: gets its listener from productionListener and names no plain transport',
    (_name, path) => {
      const text = read(path);
      expect(text).toContain('productionListener');
      expect(text).not.toMatch(/plainHttp|createServer|from 'node:http'|serve\(\{/);
      expect(text).not.toMatch(
        /process\.env\[?\.?['"]?(?:HTTP_PLAIN|ALLOW_HTTP|INSECURE|NO_TLS|TLS_DISABLED)/i,
      );
    },
  );

  it('web-ssr: the server module it starts is TLS-agnostic only through the Transport it is given (no transport of its own)', () => {
    const text = read(join(SSR, 'server.ts'));
    expect(text).not.toMatch(/plainHttp|tlsOnly|createServer/);
  });

  it('CONTROL: the dev entry does use plainHttp (the scan above can see it)', () => {
    expect(read(join(SRC, 'server.ts'))).toContain('plainHttp');
  });
});
