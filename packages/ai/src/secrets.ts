/**
 * Provider API keys must be real in `AI_MODE=live`: the repository, the compose stack and `.env.example` ship PLACEHOLDERS (the human supplies the
 * real ones later), and a placeholder that reached a vendor would fail only at the first student turn. Refusing it at boot makes production fail
 * closed instead. Replay mode never reads a key.
 */
/**
 * A placeholder is recognised by a WHOLE token of the key (split at every non-alphanumeric character), never by a substring: a genuine 40-100
 * character random key contains `tbd` or `xxx` by chance now and then, and refusing it would be a confusing boot failure. `<...>` never occurs in a
 * real key.
 */
const PLACEHOLDER_TOKEN =
  /^(?:placeholder|changeme|replaceme|example|dummy|fake|sample|todo|tbd|x{3,}|notset|inserthere)$/i;
const PLACEHOLDER_PHRASE =
  /(?:^| )(?:change me|replace me|your key|your api|test key|not set|insert here)(?: |$)/i;
const ANGLE_PLACEHOLDER = /<[^>]*>/;

export class PlaceholderApiKeyError extends Error {
  override readonly name = 'PlaceholderApiKeyError';
  constructor(secretName: string, reason: string) {
    super(`secret '${secretName}' ${reason}`);
  }
}

/** Returns the trimmed key, or throws {@link PlaceholderApiKeyError}; the key itself is never put in the message. */
export function assertRealApiKey(secretName: string, raw: string): string {
  const key = raw.trim();
  if (key.length < 20)
    throw new PlaceholderApiKeyError(secretName, 'is empty or too short to be a provider key');
  const tokens = key.split(/[^A-Za-z0-9]+/).filter((t) => t !== '');
  if (
    ANGLE_PLACEHOLDER.test(key) ||
    tokens.some((t) => PLACEHOLDER_TOKEN.test(t)) ||
    PLACEHOLDER_PHRASE.test(tokens.join(' '))
  )
    throw new PlaceholderApiKeyError(secretName, 'is a placeholder');
  if (new Set(key).size < 8) throw new PlaceholderApiKeyError(secretName, 'is a repeated pattern');
  return key;
}
