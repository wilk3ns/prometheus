/**
 * Provider API keys must be real in `AI_MODE=live`: the repository, the compose stack and `.env.example` ship PLACEHOLDERS (the human supplies the
 * real ones later), and a placeholder that reached a vendor would fail only at the first student turn. Refusing it at boot makes production fail
 * closed instead. Replay mode never reads a key.
 */
const PLACEHOLDER_WORDS =
  /(?:placeholder|changeme|change[-_ ]me|replace[-_ ]?me|your[-_ ]?(?:key|api)|example|dummy|fake|sample|todo|tbd|xxx+|test[-_]?key|not[-_ ]?set|insert[-_ ]?here|<[^>]*>)/i;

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
  if (PLACEHOLDER_WORDS.test(key)) throw new PlaceholderApiKeyError(secretName, 'is a placeholder');
  if (new Set(key).size < 8) throw new PlaceholderApiKeyError(secretName, 'is a repeated pattern');
  return key;
}
