/**
 * @prometheus/telemetry-core: the consent-aware client event batcher shared by every web surface (ENG-T7 M-0 item 4; built in M-0.3).
 *
 * Hard rules this package is held to by tooling, not by convention:
 *  - zero client storage: no localStorage, sessionStorage, IndexedDB, Cache API, CookieStore or document.cookie (ESLint zero-storage
 *    rule, ENG-T7 1.1 / ADR-12.1);
 *  - `@prometheus/contracts` is imported as types only (dependency-cruiser, ADR-S-T7-01);
 *  - <= 2.8 KB gzipped (hard cap 3.5 KB), measured in M-0.3.
 */
export {};
