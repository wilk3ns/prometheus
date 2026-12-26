import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { composeFiles, type Mode } from './layout.js';

/**
 * Compose does not look INSIDE the file behind a `configs:` entry: a changed `clamd.conf` or `guard.mjs` left the running process on the old content after `up`. So every service that mounts one carries a label
 * whose value is a variable named after the config, and the CLI fills that variable with the hash of the file: a changed file changes the definition, and Compose recreates exactly the services that mount it.
 * The variable names are a convention (`SELFHOST_CONFIG_<NAME>_HASH`); a test holds the compose file to it.
 */
export const configHashVariable = (config: string): string => `SELFHOST_CONFIG_${config.toUpperCase()}_HASH`;

/** The `configs:` entries of the compose files of this mode, as `name -> absolute file`. */
export function composeConfigFiles(mode: Mode): Map<string, string> {
  const files = new Map<string, string>();
  for (const compose of composeFiles(mode)) {
    const block = /^configs:\r?\n((?:[ #].*\r?\n|\r?\n)*)/m.exec(readFileSync(compose, 'utf8'))?.[1] ?? '';
    for (const match of block.matchAll(/^ {2}([a-z][a-z0-9_]*):\r?\n {4}file: (\S+)/gm))
      files.set(match[1] ?? '', resolve(dirname(compose), match[2] ?? ''));
  }
  return files;
}

/** One variable per config file: the sha256 of its content. */
export function configHashEnvironment(mode: Mode): Record<string, string> {
  return Object.fromEntries(
    [...composeConfigFiles(mode)].map(([name, file]) => [
      configHashVariable(name),
      createHash('sha256').update(readFileSync(file)).digest('hex'),
    ]),
  );
}
