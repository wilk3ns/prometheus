import { describe, expect, it } from 'vitest';
import { BINDS, LISTENERS, allowed, networksOf, publishedCrossing } from '../proof/network-matrix.mjs';
import { SERVICE_TABLE, composeServices, oneShotServices } from '../service-table.mjs';

/** The expectation the full matrix is judged by comes from the service table alone. */
describe('network matrix expectation', () => {
  const running = composeServices('rehearsal').filter((s) => !oneShotServices().includes(s));

  it('lists listeners only for services of the table, and every bind is a network of its service', () => {
    for (const service of Object.keys(LISTENERS)) expect(running).toContain(service);
    for (const [service, network] of Object.entries(BINDS)) expect(networksOf(service)).toContain(network);
  });

  it('allows a shared network and refuses every other', () => {
    expect(allowed('edge', 'core', 'front', 8787)).toBe(true);
    expect(allowed('core', 'postgres', 'data', 5432)).toBe(true);
    expect(allowed('edge', 'postgres', 'data', 5432)).toBe(false);
    expect(allowed('doc-sandbox', 'clamd', 'clamd_internal', 3310)).toBe(false);
  });

  it('refuses an application on a network it shares but does not bind', () => {
    expect(allowed('postgres', 'core', 'data', 8787)).toBe(false);
  });

  it('lets the curator’s namespace reach the three stores only', () => {
    expect(allowed('curator', 'minio', 'data', 9000)).toBe(true);
    for (const target of running)
      for (const port of LISTENERS[target] ?? [])
        for (const network of networksOf(target))
          if (allowed('curator', target, network, port))
            expect(['postgres', 'valkey', 'minio']).toContain(target);
  });

  it('a table with one service on an extra network changes the expectation (what the live control sees)', () => {
    const widened = SERVICE_TABLE.map((row) =>
      row.service === 'web-ssr' ? { ...row, networks: [...row.networks, 'data'] } : row,
    );
    expect(allowed('web-ssr', 'postgres', 'data', 5432)).toBe(false);
    expect(allowed('web-ssr', 'postgres', 'data', 5432, widened)).toBe(true);
  });

  it('leaves to the engine only a published port seen from another open network', () => {
    expect(publishedCrossing('core', 'mailpit', 'mail_pub', 8025)).toBe(true);
    expect(publishedCrossing('clamav-updater', 'edge', 'edge_pub', 8443)).toBe(true);
    // no route out, the curator's rules, an internal network, a port that is not published: all strict
    expect(publishedCrossing('postgres', 'edge', 'edge_pub', 8443)).toBe(false);
    expect(publishedCrossing('curator', 'edge', 'edge_pub', 8443)).toBe(false);
    expect(publishedCrossing('core', 'edge', 'ops_front', 8443)).toBe(false);
    expect(publishedCrossing('core', 'mailpit', 'mail_pub', 1025)).toBe(false);
  });
});
