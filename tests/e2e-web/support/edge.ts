// Coordinates of the local 4-origin edge test (ENG-T7 M-D1). `pnpm e2e:edge` (scripts/edge/edge.mjs test) starts the Caddy edge against
// these upstream stub ports and sets the same variables for Playwright.
export const EDGE_PORT = Number(process.env['EDGE_PORT'] ?? '7080');
export const STUB_PORT = {
  core: Number(process.env['CORE_HTTP_PORT'] ?? '18787'),
  'ops-api': Number(process.env['OPS_API_HTTP_PORT'] ?? '18788'),
  ssr: Number(process.env['WEB_PUBLIC_SSR_PORT'] ?? '17111'),
} as const;

export type UpstreamName = keyof typeof STUB_PORT;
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
