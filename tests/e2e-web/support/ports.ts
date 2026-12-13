/** Probe static servers (playwright.config.ts). Distinct from the dev servers (7111-7113) and the edge (EDGE_PORT, default 7080). */
export const PORT = {
  app: 7181,
  ops: 7182,
  publicProbe: 7183,
  publicProbeUnhashed: 7184,
  public: 7185,
} as const;

export const url = (port: number, path = '/'): string => `http://127.0.0.1:${String(port)}${path}`;
