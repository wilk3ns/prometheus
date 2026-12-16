import type { Refusals } from './errors.js';
import { rehearsalOnlyAllowed, type DeploymentFacts } from './rehearsal.js';

/**
 * R1 early read M-13 and M-14: values with a legal, money or document effect that a PRODUCTION profile never takes from a default. Under dev-test every one of them keeps its default; under
 * `self-hosted` and `azure` an unset or blank value is refused with `SETTING_REQUIRED`, naming the key and its choices, so a stale or hand-edited settings file can never start a stack on a
 * catalogue, a VAT regime, a season, a campaign state or a document-checking state nobody chose.
 */
export const EXPLICIT_PRODUCTION_SETTINGS = Object.freeze({
  PRICING_CATALOG: 'BETA_PRE_VAT or OPTION_C_VAT_INCLUSIVE',
  AZ_VAT_REGIME: 'PRE_STS_BETA or POST_STS_INCLUSIVE',
  ACTIVE_SEASON: 'for example 2027-FALL',
  CAMPAIGNS_ENABLED: 'true or false (it replaces the removed FOUNDING_BETA_ENABLED)',
  DOCUMENT_CHECKING: 'enabled or disabled (disabled is legal in a rehearsal only)',
} as const);

export type ExplicitSettingName = keyof typeof EXPLICIT_PRODUCTION_SETTINGS;
export const EXPLICIT_SETTING_NAMES = Object.freeze(
  Object.keys(EXPLICIT_PRODUCTION_SETTINGS) as ExplicitSettingName[],
);

/** Compose passes a blank value for an unset setting; to the loaders a blank value is "not set". */
const isBlank = (value: string | undefined): boolean => value === undefined || value.trim() === '';

/** The environment with the named keys removed when they are blank, so one coded refusal replaces a type error on an empty string. */
export function withoutBlank(
  env: Readonly<Record<string, string | undefined>>,
  keys: readonly string[],
): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(env).filter(([key, value]) => !keys.includes(key) || !isBlank(value)),
  );
}

/** Keys a production environment may carry blank (Compose renders them empty): they are treated as unset before parsing. */
export const BLANK_AS_UNSET_KEYS: readonly string[] = [
  ...EXPLICIT_SETTING_NAMES,
  'TELEGRAM_BOT_USERNAME',
  'SANDBOX_URL',
];

/** The explicit settings of a production profile, and the bot username when the student bot is on. */
export function requireExplicitSettings(
  env: Readonly<Record<string, string | undefined>>,
  profile: string,
  telegramEnabled: boolean,
  refusals: Refusals,
): void {
  for (const [name, choices] of Object.entries(EXPLICIT_PRODUCTION_SETTINGS))
    if (isBlank(env[name]))
      refusals.add(
        'SETTING_REQUIRED',
        `${name}: required when INFRA_PROFILE=${profile} (${choices}); no default exists on a production profile`,
      );
  if (telegramEnabled && isBlank(env['TELEGRAM_BOT_USERNAME']))
    refusals.add(
      'SETTING_REQUIRED',
      `TELEGRAM_BOT_USERNAME: required when TELEGRAM=enabled (the username of YOUR bot, without @); no default exists on a production profile`,
    );
}

export interface DocumentChecking {
  /** `false`: no document is accepted, scanned or stored as clean (the pipeline is not composed). Legal in a rehearsal only. */
  readonly enabled: boolean;
}

/**
 * `DOCUMENT_CHECKING=enabled|disabled` (M-13). `enabled` needs the sandbox (`SANDBOX_URL`) and, where an object store is configured, the endpoint the sandbox reaches it at
 * (`S3_SANDBOX_ENDPOINT`, never the public one by fallback). `disabled` is the explicit state of a stack that has no sandbox yet: it parses only where {@link rehearsalOnlyAllowed} says so
 * (`DOCUMENT_CHECKING_DISABLED_FORBIDDEN`), so a live deployment never runs without document checking, and the core says `DOCUMENT_CHECKING_DISABLED` at boot.
 */
export function resolveDocumentChecking(
  env: Readonly<Record<string, string | undefined>>,
  deployment: DeploymentFacts,
  refusals: Refusals,
): DocumentChecking {
  const raw = env['DOCUMENT_CHECKING'];
  const enabled = raw === 'enabled';
  if (isBlank(raw)) return { enabled: false };
  if (!enabled && raw !== 'disabled') {
    refusals.addPlain('DOCUMENT_CHECKING: must be one of enabled, disabled');
    return { enabled: false };
  }
  if (!enabled) {
    if (!rehearsalOnlyAllowed(deployment))
      refusals.add(
        'DOCUMENT_CHECKING_DISABLED_FORBIDDEN',
        'DOCUMENT_CHECKING=disabled parses only with VENDOR_MODE=rehearsal on a localhost edge (a live deployment never runs without document checking; set enabled and SANDBOX_URL)',
      );
    if (!isBlank(env['SANDBOX_URL']))
      refusals.addPlain('SANDBOX_URL: set while DOCUMENT_CHECKING=disabled (remove it or enable checking)');
    return { enabled: false };
  }
  if (isBlank(env['SANDBOX_URL']))
    refusals.add(
      'DOCUMENT_CHECKING_UNCOMPOSED',
      'SANDBOX_URL: required when DOCUMENT_CHECKING=enabled (the document sandbox this core submits jobs to)',
    );
  return { enabled: true };
}
