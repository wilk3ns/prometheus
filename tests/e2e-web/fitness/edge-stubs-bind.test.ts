// The throwaway upstream stubs of `pnpm e2e:edge` listen on loopback unless the caller names another address (CI: the Docker bridge gateway, which is how a Linux container reaches the host). Never a wildcard.
import { describe, expect, it } from 'vitest';
import { stubListenAddress } from '../support/edge.ts';

describe('edge stubs listen address', () => {
  it('defaults to loopback', () => {
    expect(stubListenAddress({})).toBe('127.0.0.1');
    expect(stubListenAddress({ EDGE_STUBS_LISTEN_ADDRESS: '  ' })).toBe('127.0.0.1');
  });

  it('takes the bridge gateway address CI passes', () => {
    expect(stubListenAddress({ EDGE_STUBS_LISTEN_ADDRESS: '172.17.0.1' })).toBe('172.17.0.1');
  });

  it.each(['0.0.0.0', '::', '0', '0x0', '[::]', '::ffff:0.0.0.0', '00.0.0.0'])(
    'refuses the wildcard spelling %s',
    (value) => {
      expect(() => stubListenAddress({ EDGE_STUBS_LISTEN_ADDRESS: value })).toThrow();
    },
  );

  it('refuses a name that is not an IP address', () => {
    expect(() => stubListenAddress({ EDGE_STUBS_LISTEN_ADDRESS: 'host.docker.internal' })).toThrow(
      /not an IP/,
    );
  });
});
