// The three text helpers every part of the renderer shares: tab indentation, a Caddyfile quoted string, and the path patterns of an API rule.
const T = '\t';

/** @param {string[]} lines @param {number} [depth] */
export const indent = (lines, depth = 1) => lines.map((line) => (line === '' ? '' : T.repeat(depth) + line));

/** @param {string} value */
export const quote = (value) => `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;

/** `prefix: p` forwards `p` and `p/*` (a path-segment boundary); `exact: p` only `p`. @param {{ exact?: string[], prefix?: string[] }} rule */
export const patterns = (rule) => [
  ...(rule.exact ?? []),
  ...(rule.prefix ?? []).flatMap((p) => [p, `${p}/*`]),
];
