/**
 * The shared deterministic claim validator (TC-19 F-13). Pure: no I/O, no clock, no model. A reply is untrusted model output; this package
 * decides, from the text alone plus the facts the caller proved, whether it may be shown. `INTAKE` reproduces the T3 deny-all (no facts exist,
 * so any amount, date or foreign link is a finding and there is no repair); `COUNSELOR` entails every amount and date against the facts of
 * the turn and allows one repair.
 */
export type ReplyMode = 'INTAKE' | 'COUNSELOR';

export type FindingKind = 'URL' | 'MONEY' | 'DATE' | 'GUARANTEE' | 'CREDENTIAL';

export interface Finding {
  readonly kind: FindingKind;
  /** A closed code of what tripped (never an echo of the reply). */
  readonly code: string;
}

/** The facts a counselor reply may state. Amounts are canonical decimal strings; dates are ISO `YYYY-MM-DD` (with year) and `MM-DD` (without). */
export interface FactSet {
  readonly amounts: ReadonlySet<string>;
  readonly dates: ReadonlySet<string>;
}

export interface ValidateContext {
  readonly facts: FactSet;
  /**
   * Hostnames a reply may link to: an exact host (`polimi.it`, which also admits `www.polimi.it`) or a `*.suffix` wildcard (every subdomain,
   * not the apex). Entries are lower-case ASCII (punycode for IDNs).
   */
  readonly allowHosts: ReadonlySet<string>;
  /**
   * Deactivated allow-list hosts (exact, lower-case ASCII): a host listed here, and every host under it, is refused even when a less specific entry allows it
   * (the most specific entry decides, Option B). Empty when nothing is deactivated.
   */
  readonly denyHosts?: ReadonlySet<string>;
  readonly mode: ReplyMode;
}

export type ReplyVerdict =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly findings: readonly Finding[];
      /** `COUNSELOR` only: the caller may spend one repair attempt. `INTAKE` withholds. */
      readonly repairable: boolean;
    };
