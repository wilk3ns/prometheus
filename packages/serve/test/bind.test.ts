import { describe, expect, it } from 'vitest';
import { HttpBindError, isWildcardBind, resolveBindAddress } from '../src/index.js';

/**
 * [P5b-4a ruling 3] `HTTP_BIND_ADDRESS`: the self-hosted profile binds one specific address, never the wildcard in any spelling. CONTROL for every refusal: a specific address of the same family passes.
 */
const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
    return undefined;
  } catch (error) {
    return error instanceof HttpBindError ? error.codes[0] : 'OTHER';
  }
};

describe('[P5b-4a] self-hosted refuses an unset or wildcard HTTP_BIND_ADDRESS', () => {
  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['blanks', '   '],
    ['IPv4 wildcard', '0.0.0.0'],
    ['IPv6 wildcard', '::'],
    ['bracketed IPv6 wildcard', '[::]'],
    ['long IPv6 wildcard', '0:0:0:0:0:0:0:0'],
    ['IPv6 zero with zone', '::%eth0'],
    ['IPv4-mapped wildcard', '::ffff:0.0.0.0'],
    ['IPv4-compatible wildcard', '::0.0.0.0'],
    ['single zero', '0'],
    ['hex zero', '0x0'],
    ['octal zeros', '00.00.00.00'],
    ['padded wildcard', ' 0.0.0.0 '],
  ])('%s -> HTTP_BIND_WILDCARD', (_label, value) => {
    expect(code(() => resolveBindAddress('self-hosted', value))).toBe('HTTP_BIND_WILDCARD');
    expect(isWildcardBind(value)).toBe(true);
  });

  it.each([
    ['a host name', 'core'],
    ['localhost', 'localhost'],
    ['a host and port', '10.30.0.5:8787'],
    ['a short IPv4 form', '127.1'],
  ])('%s -> HTTP_BIND_INVALID (an address literal is required)', (_label, value) => {
    expect(code(() => resolveBindAddress('self-hosted', value))).toBe('HTTP_BIND_INVALID');
  });

  it('CONTROL: one specific address passes, in either family, bracketed or not', () => {
    expect(resolveBindAddress('self-hosted', '10.30.0.5')).toBe('10.30.0.5');
    expect(resolveBindAddress('self-hosted', '127.0.0.1')).toBe('127.0.0.1');
    expect(resolveBindAddress('self-hosted', 'fd00:10::5')).toBe('fd00:10::5');
    expect(resolveBindAddress('self-hosted', '[fd00:10::5]')).toBe('fd00:10::5');
    expect(isWildcardBind('10.30.0.5')).toBe(false);
  });

  it('the message names the variable and never an address', () => {
    try {
      resolveBindAddress('self-hosted', '0.0.0.0');
      expect.unreachable();
    } catch (error) {
      expect((error as HttpBindError).issues.join(' ')).toContain('HTTP_BIND_ADDRESS');
      expect((error as HttpBindError).issues.join(' ')).not.toContain('0.0.0.0');
    }
  });
});

describe('[P5b-4a] the azure profile: the platform gives the replica its address', () => {
  it('unset means 0.0.0.0 (the platform contract); a value, if given, is validated and honoured', () => {
    expect(resolveBindAddress('azure', undefined)).toBe('0.0.0.0');
    expect(resolveBindAddress('azure', '')).toBe('0.0.0.0');
    expect(resolveBindAddress('azure', '10.0.0.7')).toBe('10.0.0.7');
    expect(resolveBindAddress('azure', '0.0.0.0')).toBe('0.0.0.0');
    expect(code(() => resolveBindAddress('azure', 'not-an-address'))).toBe('HTTP_BIND_INVALID');
  });
});
