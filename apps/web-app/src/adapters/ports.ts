/**
 * The build's adapter set (ADR-S-T7-12): a literal branch (vite.config.ts `define` fixes `VITE_VENDOR_ADAPTERS`), so the bundler drops
 * the set the build does not use; dependency-cruiser keeps adapters/prod from ever reaching adapters/local.
 */
import type { VendorAdapters } from './types';

let loading: Promise<VendorAdapters> | undefined;

export function vendorAdapters(): Promise<VendorAdapters> {
  loading ??=
    import.meta.env.VITE_VENDOR_ADAPTERS === 'local'
      ? import('./local/vendors').then((m) => m.localVendors())
      : import('./prod/vendors').then((m) => m.prodVendors());
  return loading;
}
