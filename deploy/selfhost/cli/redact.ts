/**
 * What may reach a terminal or a log excerpt: private-key and certificate blocks, long token-like runs and `password=`-style pairs are replaced. The CLI never prints a secret on purpose; this is the
 * net under the lines it quotes from a container (the last 40 log lines of an unhealthy service).
 */
const PEM_BLOCK = /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g;
const PAIR = /((?:password|passwd|secret|token|api[_-]?key|private[_-]?key)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi;
const LONG_RUN = /[A-Za-z0-9+/_=-]{32,}/g;

export function redact(text: string): string {
  return text
    .replace(PEM_BLOCK, '[redacted: PEM block]')
    .replace(PAIR, '$1[redacted]')
    .replace(LONG_RUN, '[redacted]');
}

export function lastLines(text: string, count: number): string[] {
  return text
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .slice(-count)
    .map(redact);
}
