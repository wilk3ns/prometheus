import { describe, expect, it } from 'vitest';
import { serviceLines } from '../cli/status.js';
import { composeServices } from '../service-table.mjs';
import type { ComposeRow } from '../cli/up.js';

/** `selfhost:status` prints a line for every service of the table, whatever Compose reports. */
describe('serviceLines', () => {
  const services = composeServices('rehearsal');
  const healthy: ComposeRow[] = services.map((Service) => ({ Service, State: 'running', Health: 'healthy' }));
  const lineOf = (lines: readonly string[], service: string): string =>
    lines.find((line) => line.trim().split(/\s+/)[0] === service) ?? '';

  it('has one line per service of the table, in table order, minio-init included', () => {
    const lines = serviceLines(healthy, services);
    expect(lines.map((line) => line.trim().split(/\s+/)[0])).toEqual(services);
    expect(services).toContain('minio-init');
  });

  it('a service without a container reads "not running", never healthy', () => {
    const lines = serviceLines(
      healthy.filter((row) => row.Service !== 'clamd'),
      services,
    );
    expect(lineOf(lines, 'clamd')).toMatch(/not running \(no container\)$/);
  });

  it('a stopped container reads its state and exit code, not the health it last reported', () => {
    const rows = healthy.map((row) =>
      row.Service === 'core' ? { ...row, State: 'exited', ExitCode: 0 } : row,
    );
    const line = lineOf(serviceLines(rows, services), 'core');
    expect(line).toMatch(/exited, exit code 0$/);
    expect(line).not.toContain('healthy');
  });

  it('a container the table does not know is shown too', () => {
    const rows = [...healthy, { Service: 'stray', State: 'running' }];
    expect(lineOf(serviceLines(rows, services), 'stray')).toContain('running');
  });
});
