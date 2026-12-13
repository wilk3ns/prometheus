export declare const VAULT_PIN: string;
export declare const PINNED: Record<string, readonly [vaultPath: string, sha256: string]>;
export declare function checkTokens(options?: {
  vendorDir?: string;
  /** defaults to PROMETHEUS_VAULT_DIR; `null` skips the vault comparison */
  vaultDir?: string | null;
  log?: (line: string) => void;
}): string[];
