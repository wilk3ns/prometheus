/**
 * Host allowlist patterns (ENG-T3 §0.1 item 4): an exact host (`api.openai.com`) or a leading wildcard that
 * stands for exactly ONE non-empty DNS label prefix: `*.openai.azure.com` matches `acme.openai.azure.com`,
 * `*-aiplatform.googleapis.com` matches `europe-west3-aiplatform.googleapis.com`. The wildcard never spans a
 * dot, so `a.b.openai.azure.com` and `evil.com.openai.azure.com.attacker` never match. Case-insensitive.
 */
export function hostMatchesPattern(host: string, pattern: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  const p = pattern.trim().toLowerCase();
  if (p === '' || h === '') return false;
  if (!p.startsWith('*')) return h === p;
  const suffix = p.slice(1);
  if (suffix === '' || suffix.includes('*') || !h.endsWith(suffix)) return false;
  const prefix = h.slice(0, h.length - suffix.length);
  return prefix !== '' && !prefix.includes('.') && /^[a-z0-9-]+$/.test(prefix);
}

export function hostAllowed(host: string, patterns: readonly string[]): boolean {
  return patterns.some((p) => hostMatchesPattern(host, p));
}

/** Comma-separated pattern list -> trimmed, lower-cased, non-empty entries. */
export function parseHostPatterns(value: string): string[] {
  return value
    .split(',')
    .map((p) => p.trim().toLowerCase())
    .filter((p) => p !== '');
}
