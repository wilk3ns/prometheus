/**
 * The closed set of startup refusal codes (ADR-S-T8-01 and its amendment A1). A code names the RULE that stopped the process, so an operator, a test and a
 * preflight can all say the same word; the detail names the variable and never a value.
 */
export type RefusalCode =
  | 'PG_TLS_REQUIRED'
  | 'VALKEY_TLS_REQUIRED'
  | 'VALKEY_PASSWORD_IN_URL'
  | 'PG_PASSWORD_IN_URL'
  | 'S3_TLS_REQUIRED'
  | 'FIXTURE_HOSTS_FORBIDDEN'
  | 'PII_HOSTS_UNPINNED'
  | 'LOCAL_FAKE_FORBIDDEN'
  | 'CONFIG_KEY_REMOVED'
  | 'VENDOR_HALF_CONFIGURED'
  | 'TURNSTILE_DISABLED_FORBIDDEN'
  | 'AI_REPLAY_FORBIDDEN'
  | 'MAIL_SINK_FORBIDDEN'
  | 'REHEARSAL_FORBIDDEN_ON_AZURE'
  | 'REHEARSAL_REQUIRES_LOCALHOST_EDGE'
  | 'REHEARSAL_REQUIRES_LOCALHOST_DOMAIN'
  | 'REHEARSAL_PUBLIC_BIND_FORBIDDEN'
  | 'REHEARSAL_DATA_PRESENT'
  | 'REHEARSAL_MARKER_MISSING'
  | 'OPS_ALERTS_DISABLED_FORBIDDEN'
  | 'DEPLOYMENT_FACTS_MISMATCH'
  | 'IMPRINT_REQUIRED_FOR_PUBLIC_DOMAIN'
  | 'MAIL_REQUIRED_FOR_PAYMENTS'
  | 'SIGN_IN_UNAVAILABLE'
  | 'CLIENT_IP_HEADER_REQUIRED'
  | 'CLIENT_IP_HEADER_INVALID'
  | 'SETTING_REQUIRED'
  | 'DOCUMENT_CHECKING_DISABLED_FORBIDDEN'
  | 'DOCUMENT_CHECKING_UNCOMPOSED'
  | 'EGRESS_RULES_MISSING'
  | 'EGRESS_CANARY_MISSING'
  | 'VAULT_READER_REQUIRED'
  | 'RESTORE_REPLAY_PENDING'
  | 'RESTORE_AWAITING_CONFIRMATION';

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
  /** The refusal codes among the issues (empty for a plain parse failure). */
  readonly codes: readonly RefusalCode[];
  constructor(
    readonly issues: readonly string[],
    codes: readonly RefusalCode[] = [],
  ) {
    super(`Invalid configuration:\n${issues.map((i) => `  - ${i}`).join('\n')}`);
    this.codes = [...new Set(codes)];
  }
}

/** Collects every violated rule of one load, so the operator sees them all at once instead of one per restart. */
export class Refusals {
  private readonly issues: string[] = [];
  private readonly found: RefusalCode[] = [];

  add(code: RefusalCode, detail: string): void {
    this.issues.push(`${code}: ${detail}`);
    this.found.push(code);
  }

  /** A plain (uncoded) issue, for rules that existed before the codes. */
  addPlain(issue: string): void {
    this.issues.push(issue);
  }

  get any(): boolean {
    return this.issues.length > 0;
  }

  throwIfAny(): void {
    if (this.any) throw new ConfigError(this.issues, this.found);
  }
}
