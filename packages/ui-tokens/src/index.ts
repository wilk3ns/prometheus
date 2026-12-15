/**
 * @prometheus/ui-tokens: Brand v2.1 for every web surface (ADR-S-T7-05/06).
 *
 * Stylesheets are consumed by path, never through this module: `@prometheus/ui-tokens/css` (layer order, vendored tokens, reset, base)
 * and `@prometheus/ui-tokens/fonts` (self-hosted faces). Brand files under `src/vendor/` are byte-identical to the vault pin below and
 * are proven so by `pnpm tokens:check`.
 */

/** The vault commit the vendored brand files were copied from. Bump only together with a re-vendor and `pnpm tokens:check`. */
export const BRAND_VAULT_PIN = '48798e0';
