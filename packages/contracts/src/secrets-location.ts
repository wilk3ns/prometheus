/**
 * Where a process finds its secrets (ADR-S-T8-02, ARCHITECT-GEO-AZURE-RULING s2): a directory of one-file-per-secret on the self-hosted stack, or an Azure Key Vault. The ONE shape that the
 * core, the ops-api and the migrate one-shot (and the curator in P6) take from their configuration and hand to `openSecrets(location, allowed)` of `@prometheus/infra-adapters/file-secrets`.
 */
export type SecretsLocation =
  | { readonly kind: 'dir'; readonly dir: string }
  | {
      readonly kind: 'key-vault';
      readonly vaultUrl: string;
      /** The client id of the user-assigned managed identity this process asks with (not a secret). */
      readonly identityClientId: string;
    };
