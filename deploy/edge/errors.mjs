/**
 * A refusal of the edge's inputs (ADR-S-T8-07): `code` is the closed word an operator, a test and the entry's `BOOT_REFUSED` line all use; the message names the
 * variable and never a value. Thrown by the pure modules of this package, mapped to the boot line by `apps/edge`.
 */
export class EdgeConfigError extends Error {
  /** @param {string} code @param {string} detail */
  constructor(code, detail) {
    super(`${code}: ${detail}`);
    this.name = 'EdgeConfigError';
    this.code = code;
    this.detail = detail;
  }
}
