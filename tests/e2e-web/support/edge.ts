import { isIP } from 'node:net';

// Coordinates of the local 4-origin edge test (ENG-T7 M-D1). `pnpm e2e:edge` (scripts/edge/edge.mjs test) starts the Caddy edge against
// these upstream stub ports and sets the same variables for Playwright.
export const EDGE_PORT = Number(process.env['EDGE_PORT'] ?? '7080');
export const STUB_PORT = {
  core: Number(process.env['CORE_HTTP_PORT'] ?? '18787'),
  'ops-api': Number(process.env['OPS_API_HTTP_PORT'] ?? '18788'),
  ssr: Number(process.env['WEB_PUBLIC_SSR_PORT'] ?? '17111'),
} as const;

export type UpstreamName = keyof typeof STUB_PORT;

/**
 * The address the throwaway upstream stubs listen on. Loopback by default: nothing on the LAN can reach them. On Linux the edge container reaches the host through the Docker bridge gateway,
 * not through loopback, so CI passes that gateway address (read at run time with `docker network inspect bridge`) in `EDGE_STUBS_LISTEN_ADDRESS`. A wildcard is refused: it would publish the stubs on every interface.
 */
export function stubListenAddress(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const value = (env['EDGE_STUBS_LISTEN_ADDRESS'] ?? '').trim();
  if (value === '') return '127.0.0.1';
  if (isIP(value) === 0) throw new Error(`EDGE_STUBS_LISTEN_ADDRESS is not an IP address: ${value}`);
  if (/^(0+(\.0+){0,3}|0x0+|::|(::ffff:)?0\.0\.0\.0|\[::\])$/i.test(value))
    throw new Error('EDGE_STUBS_LISTEN_ADDRESS must not be a wildcard address');
  return value;
}
export type OriginName = 'public' | 'pay' | 'app' | 'ops';

export const HOST: Record<OriginName, string> = {
  public: 'prometheusedu.localhost',
  pay: 'pay.prometheusedu.localhost',
  app: 'app.prometheusedu.localhost',
  ops: 'ops.prometheusedu.localhost',
};

/** The URL a browser uses (Chromium resolves *.localhost to loopback itself). */
export const originUrl = (origin: OriginName, path = '/'): string =>
  `http://${HOST[origin]}:${String(EDGE_PORT)}${path}`;
