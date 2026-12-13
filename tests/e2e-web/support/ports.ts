/** Probe static servers (playwright.config.ts). Distinct from the dev servers (7111-7113) and the edge (EDGE_PORT, default 7080). */
export const PORT = {
  app: 7181,
  ops: 7182,
  publicProbe: 7183,
  publicProbeUnhashed: 7184,
  public: 7185,
  /** M-0.3: the shared-packages gallery (test-only build of packages/feedback-whisper/test/gallery). */
  gallery: 7186,
  /** ADR-S-T7-21: the Stripe-key pay. build under the pay. production CSP (playwright.stripe.config.ts, env-gated). */
  stripePay: 7187,
  /** T7 M-A1R: the founder mockup (vault mockup/, read-only) for the side-by-side comparison (specs/mockup-compare, vault-gated). */
  mockup: 7188,
  /** T7 M-A3R: the vault's mockup/ and brand/ (read-only) for the pay. comparison, and the stand-in pay. build it is compared with. */
  mockupPay: 7189,
  mockupPayBuild: 7190,
} as const;

export const url = (port: number, path = '/'): string => `http://127.0.0.1:${String(port)}${path}`;
