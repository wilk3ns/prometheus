import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { composeRunOptions } from '../cli/compose.js';
import { composeConfigFiles, configHashEnvironment, configHashVariable } from '../cli/config-hash.js';
import { COMPOSE_BASE, composeFiles } from '../cli/layout.js';
import { Settings } from '../cli/settings.js';

/** A changed config file must change the definition of every service that mounts it, or Compose keeps the old container. */
const text = readFileSync(COMPOSE_BASE, 'utf8');
/** The service blocks of the base file, by name. */
const services = new Map(
  text
    .slice(text.indexOf('\nservices:\n'), text.indexOf('\nconfigs:\n'))
    .split(/^(?= {2}[a-z][a-z0-9-]*:\r?$)/m)
    .map((block) => [/^ {2}([a-z][a-z0-9-]*):/.exec(block)?.[1] ?? '', block]),
);

describe('config file hashes', () => {
  it('reads every configs entry of the compose file', () => {
    const declared = [...text.slice(text.indexOf('\nconfigs:\n')).matchAll(/^ {4}file: /gm)].length;
    expect(composeConfigFiles('rehearsal').size).toBe(declared);
    expect(composeFiles('rehearsal')).toContain(COMPOSE_BASE);
  });

  it('every service that mounts a config carries that config’s hash label', () => {
    let mounts = 0;
    for (const [service, block] of services)
      for (const match of block.matchAll(/- source: (\w+)/g)) {
        const name = match[1] ?? '';
        mounts += 1;
        expect(block, `${service} mounts ${name}`).toContain(
          `com.prometheus.config.${name}: \${${configHashVariable(name)}:-}`,
        );
      }
    expect(mounts).toBeGreaterThanOrEqual(composeConfigFiles('rehearsal').size);
  });

  it('every compose call of the CLI carries a 64-hex hash for each file', () => {
    const env = composeRunOptions('rehearsal', new Settings([['SELFHOST_MODE', 'rehearsal']])).env ?? {};
    expect(env).toEqual(configHashEnvironment('rehearsal'));
    for (const name of composeConfigFiles('rehearsal').keys())
      expect(env[configHashVariable(name)]).toMatch(/^[0-9a-f]{64}$/);
  });
});
