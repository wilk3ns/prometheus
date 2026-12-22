import type { SignatureDatabase } from '@prometheus/contracts';

/** What the document pipeline's malware scanner is running with (T8 P6-4). Read-only; it scans nothing. */
export interface ScannerStatusPort {
  /** The signature database the running engine has loaded, or `undefined` when it cannot be told (the pipeline is down or has no database). */
  signatureDatabase(): Promise<SignatureDatabase | undefined>;
}
