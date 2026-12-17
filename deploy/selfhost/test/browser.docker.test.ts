// T8 P5c: the running deployment through a real browser. It needs `prometheus-selfhost` UP (pnpm selfhost:up) and runs only when SELFHOST_BROWSER_CHECK=1, so `pnpm test:selfhost` never needs a running stack.
// Headless Chromium trusts ONLY the generated edge CA (one public-key pin for this browser instance; the Windows certificate store is not touched), opens one page of each origin and signs in once through Mailpit.
import { createHash, X509Certificate } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { connect } from 'node:tls';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DockerCli } from '../cli/docker.js';
import { runHelper } from '../cli/helper.js';
import { DEFAULT_PROJECT, postgresImage, REPO_ROOT } from '../cli/layout.js';
import { readSettings } from '../cli/settings.js';
import { pathsFor } from '../cli/layout.js';

/** The few Playwright calls used here (this package does not depend on Playwright; it is resolved from tests/e2e-web at run time). */
interface Page {
  goto(
    url: string,
    options?: { waitUntil: 'domcontentloaded' },
  ): Promise<{ ok(): boolean; status(): number } | null>;
  title(): Promise<string>;
  close(): Promise<void>;
  evaluate<Result, Arg>(run: (arg: Arg) => Promise<Result>, arg: Arg): Promise<Result>;
}
interface BrowserContext {
  newPage(): Promise<Page>;
}
interface Browser {
  newContext(options?: { ignoreHTTPSErrors: boolean }): Promise<BrowserContext>;
  close(): Promise<void>;
}
interface Chromium {
  launch(options?: { args: string[] }): Promise<Browser>;
}

const enabled = process.env['SELFHOST_BROWSER_CHECK'] === '1';
const docker = new DockerCli();

async function publicPem(file: 'edge-ca.pem' | 'stack-ca.pem'): Promise<string> {
  const result = await runHelper(docker, {
    project: DEFAULT_PROJECT,
    image: postgresImage(),
    entrypoint: 'sh',
    args: ['-c', `cat /vol/pki_public/${file}`],
    mounts: [{ volume: 'pki_public', readOnly: true }],
    writes: false,
  });
  expect(result.code).toBe(0);
  return result.stdout;
}

const spkiPin = (certificate: X509Certificate): string =>
  createHash('sha256')
    .update(certificate.publicKey.export({ type: 'spki', format: 'der' }))
    .digest('base64');

/**
 * Chromium on Windows has no per-instance trust store. What it can be given is a public-key pin for a certificate whose chain it cannot build. So the TRUST DECISION is made here, by Node's TLS client
 * with the generated edge CA as the ONLY trust anchor and the host name checked: the leaf the edge presents for `host` must chain to that CA, and only then is its key pinned for the browser.
 */
function verifiedLeafPin(host: string, port: number, caPem: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(
      {
        host: '127.0.0.1',
        port,
        servername: host,
        ca: caPem,
        checkServerIdentity: (name, cert) =>
          cert.subjectaltname?.includes(`DNS:${name}`)
            ? undefined
            : new Error(`${name} is not in the certificate`),
      },
      () => {
        const peer = socket.getPeerCertificate();
        const verified = socket.authorized;
        socket.end();
        if (!verified) reject(new Error(`${host}: the certificate does not chain to the generated CA`));
        else resolve(spkiPin(new X509Certificate(peer.raw)));
      },
    );
    socket.on('error', reject);
  });
}

function mailpitJson(port: number, ca: string, path: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest({ host: '127.0.0.1', port, path, ca }, (res) => {
      let body = '';
      res.on('data', (chunk: Buffer) => (body += chunk.toString()));
      res.on('end', () => resolve(JSON.parse(body) as unknown));
    });
    req.on('error', reject);
    req.end();
  });
}

describe.skipIf(!enabled)(
  "[T8-P5c] the founder's running deployment in headless Chromium, trusting only the generated CA",
  () => {
    it('one page of each origin loads over verified TLS, and a sign-in code arrives in Mailpit and signs a student in', async () => {
      const settings = readSettings(pathsFor(DEFAULT_PROJECT).settings);
      if (settings === undefined)
        throw new Error(
          'prometheus-selfhost is not initialised: run pnpm selfhost:init and pnpm selfhost:up first',
        );
      const domain = settings.get('PUBLIC_BASE_DOMAIN') ?? '';
      const suffix = settings.get('PUBLIC_PORT_SUFFIX') ?? '';
      const mailPort = Number(settings.get('MAILPIT_PORT') ?? '8825');
      const edgePem = await publicPem('edge-ca.pem');
      const stackPem = await publicPem('stack-ca.pem');

      const require = createRequire(join(REPO_ROOT, 'tests/e2e-web/package.json'));
      const { chromium } = require('@playwright/test') as { chromium: Chromium };
      const hosts = [domain, `app.${domain}`, `ops.${domain}`];
      const httpsPort = Number(settings.get('EDGE_HTTPS_PORT') ?? '443');
      const pins = await Promise.all(hosts.map((host) => verifiedLeafPin(host, httpsPort, edgePem)));
      const browser = await chromium.launch({
        args: [`--ignore-certificate-errors-spki-list=${[...new Set(pins)].join(',')}`],
      });
      try {
        const context = await browser.newContext({ ignoreHTTPSErrors: false });
        const seen: Record<string, number> = {};
        for (const [name, host] of [
          ['site', domain],
          ['app', `app.${domain}`],
          ['ops', `ops.${domain}`],
        ] as const) {
          const page = await context.newPage();
          const response = await page.goto(`https://${host}${suffix}/`, { waitUntil: 'domcontentloaded' });
          seen[name] = response?.status() ?? 0;
          expect(response?.ok(), `${name} ${String(response?.status())}`).toBe(true);
          expect(await page.title()).not.toBe('');
          await page.close();
        }

        // control: the same browser WITHOUT the pin refuses the same page (the warning is real, the trust is what the pin gives)
        const strict = await chromium.launch();
        try {
          const page = await (await strict.newContext()).newPage();
          await expect(page.goto(`https://${domain}${suffix}/`)).rejects.toThrow(/ERR_CERT/);
        } finally {
          await strict.close();
        }

        const app = await context.newPage();
        await app.goto(`https://app.${domain}${suffix}/`, { waitUntil: 'domcontentloaded' });
        const email = `founder-run-${String(Date.now())}@example.com`;
        const start = await app.evaluate(async (address: string) => {
          const res = await fetch('/api/v1/auth/email/start', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ email: address, preferred_language: 'en', turnstile_token: 'rehearsal' }),
          });
          return res.status;
        }, email);
        expect(start).toBe(202);

        let code: string | undefined;
        for (let attempt = 0; attempt < 20 && code === undefined; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          const list = (await mailpitJson(mailPort, stackPem, '/api/v1/messages')) as {
            messages: { Subject: string; To: { Address: string }[] }[];
          };
          code = list.messages
            .find((m) => m.To.some((t) => t.Address === email))
            ?.Subject.match(/(\d{6})/)?.[1];
        }
        expect(code, 'the six-digit code arrived in Mailpit').toBeDefined();

        const verified = await app.evaluate(
          async ({ address, otp }: { address: string; otp: string }) => {
            const res = await fetch('/api/v1/auth/email/verify', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ email: address, otp }),
            });
            return {
              status: res.status,
              hasToken: typeof ((await res.json()) as { access_token?: unknown }).access_token === 'string',
            };
          },
          { address: email, otp: code ?? '' },
        );
        expect(verified).toEqual({ status: 200, hasToken: true });
        expect(Object.values(seen).every((status) => status === 200)).toBe(true);
      } finally {
        await browser.close();
      }
    }, 120_000);
  },
);
