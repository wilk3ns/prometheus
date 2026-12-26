/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** ADR-S-T7-12 / A1 H-1: the only build-time switch (vite.config.ts `define`); everything else is the runtime config. */
  readonly VITE_VENDOR_ADAPTERS?: string;
}
