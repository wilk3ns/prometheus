import { X509Certificate } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { type SelfhostError } from '../cli/errors.js';
import { pathsFor } from '../cli/layout.js';
import { runTrust, thumbprint, trustCommands } from '../cli/trust.js';
import { dockerRunning, FakeDocker, when } from './support/fake-docker.js';

const work = mkdtempSync(join(tmpdir(), 'selfhost-trust-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));

/** A real self-signed certificate, made with the openssl of the Postgres image the CLI itself uses would need Docker; Node cannot sign one, so the test PEM comes from this fixed public sample. */
const SAMPLE_PEM = `-----BEGIN CERTIFICATE-----
MIIBtjCCAVugAwIBAgITBmyf1XSXNmY/Owua2eaTJRugEzAKBggqhkjOPQQDAjA5
MQswCQYDVQQGEwJVUzEPMA0GA1UEChMGQW1hem9uMRkwFwYDVQQDExBBbWF6b24g
Um9vdCBDQSAzMB4XDTE1MDUyNjAwMDAwMFoXDTQwMDUyNjAwMDAwMFowOTELMAkG
A1UEBhMCVVMxDzANBgNVBAoTBkFtYXpvbjEZMBcGA1UEAxMQQW1hem9uIFJvb3Qg
Q0EgMzBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABCmXp8ZBf8ANm+gBG1bG8lKl
ui2yEujSLtf6ycXYqm0fc4E7O5hrOXwzpcVOho6AF2hiRVd9RFgdszflZwjrZt6j
QjBAMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgGGMB0GA1UdDgQWBBSr
ttvXBp43rDCGB5Fwx5zEGbF4wDAKBggqhkjOPQQDAgNJADBGAiEA4IWSoxe3jfkr
BqWTrBqYaGFy+uGh0PsceGUmUBSTxuICIQDRQkAQm3QUsNyOzxWR78qOjIfXBXWt
mmWwPB1CzwSHFg==
-----END CERTIFICATE-----`;

function setup(platform: NodeJS.Platform) {
  const programs: { program: string; args: readonly string[] }[] = [];
  const said: string[] = [];
  const docker = new FakeDocker([dockerRunning, when(['run'], { stdout: SAMPLE_PEM })]);
  const paths = pathsFor('prometheus-probe-p5c-unit', join(work, platform));
  return {
    programs,
    said,
    docker,
    paths,
    ctx: {
      docker,
      project: 'prometheus-probe-p5c-unit',
      paths,
      say: (line: string) => said.push(line),
      platform,
      runProgram: (program: string, args: readonly string[]) => {
        programs.push({ program, args });
        return Promise.resolve({ code: 0, stdout: '', stderr: '' });
      },
    },
  };
}

describe('[T8-P5c] certificate trust is a separate command that only the founder runs', () => {
  it('--show explains, writes the PUBLIC certificate only, and runs no program at all', async () => {
    const t = setup('win32');
    await runTrust(t.ctx, { show: true, remove: false });
    expect(t.programs).toEqual([]);
    expect(readFileSync(t.paths.edgeCaCopy, 'utf8')).toBe(SAMPLE_PEM);
    expect(t.said.join('\n')).toContain('certutil -user -addstore Root');
    expect(t.said.join('\n')).toContain(thumbprint(SAMPLE_PEM));
    expect(readFileSync(t.paths.edgeCaCopy, 'utf8')).not.toMatch(/PRIVATE KEY/);
  });

  it('trust adds to the CURRENT USER store only (no administrator rights, no machine store, no hosts file, no firewall)', async () => {
    const t = setup('win32');
    await runTrust(t.ctx, { show: false, remove: false });
    expect(t.programs).toEqual([
      { program: 'certutil', args: ['-user', '-addstore', 'Root', t.paths.edgeCaCopy] },
    ]);
  });

  it("--remove deletes by the certificate's SHA-1 thumbprint, from the current user store", async () => {
    const t = setup('win32');
    await runTrust(t.ctx, { show: false, remove: true });
    expect(t.programs).toEqual([
      { program: 'certutil', args: ['-user', '-delstore', 'Root', thumbprint(SAMPLE_PEM)] },
    ]);
    expect(thumbprint(SAMPLE_PEM)).toMatch(/^[0-9A-F]{40}$/);
    expect(new X509Certificate(SAMPLE_PEM).fingerprint.replace(/:/g, '')).toBe(thumbprint(SAMPLE_PEM));
  });

  it('control: on another system it is refused with TRUST_UNAVAILABLE and runs nothing', async () => {
    const t = setup('linux');
    let caught: unknown;
    try {
      await runTrust(t.ctx, { show: false, remove: false });
    } catch (error) {
      caught = error;
    }
    expect((caught as SelfhostError).code).toBe('TRUST_UNAVAILABLE');
    expect(t.programs).toEqual([]);
  });

  it('control: no other command of the CLI can reach certutil (the trust module is the only caller)', () => {
    const files = ['init.ts', 'up.ts', 'down.ts', 'status.ts', 'main.ts', 'docker.ts'];
    for (const file of files)
      expect(readFileSync(new URL(`../cli/${file}`, import.meta.url), 'utf8')).not.toMatch(
        /certutil|hosts|netsh|setx|reg add/i,
      );
    expect(trustCommands('a.pem', 'AB').add).toContain('-user');
    expect(existsSync(work)).toBe(true);
  });
});

// ---- T8 P6-1 item 7: `trust --remove` after a purge. The thumbprint is recorded OUTSIDE pki_public, the purge prints the exact command, and the seam (`runProgram`) means nothing here ever reaches Windows.
import { rmSync as removeFile } from 'node:fs';
import { runDown } from '../cli/down.js';

describe('[T8-P6-1 item 7] the certificate of a purged deployment can still be removed from Windows', () => {
  const PROJECT = 'prometheus-probe-p61-unit';
  const purge = (docker: FakeDocker, paths: ReturnType<typeof setup>['paths'], said: string[]) =>
    runDown(
      { docker, project: PROJECT, paths, say: (line) => said.push(line) },
      { purgeData: true, confirm: PROJECT, exportErasures: () => Promise.resolve() },
    );

  it('trust writes the thumbprint to a record outside every volume (it is public information)', async () => {
    const t = setup('win32');
    await runTrust(t.ctx, { show: false, remove: false });
    const record = JSON.parse(readFileSync(t.paths.trustRecord, 'utf8')) as { thumbprint: string };
    expect(record.thumbprint).toBe(thumbprint(SAMPLE_PEM));
    expect(t.paths.trustRecord.startsWith(t.paths.generated)).toBe(true);
    expect(readFileSync(t.paths.trustRecord, 'utf8')).not.toMatch(/BEGIN|PRIVATE/);
  });

  it('a purge prints the exact removal command BEFORE the certificate is gone, keeps the record, and --remove then works with the volume gone', async () => {
    const t = setup('win32');
    await runTrust(t.ctx, { show: false, remove: false });
    const print = thumbprint(SAMPLE_PEM);
    const said: string[] = [];
    await purge(t.docker, t.paths, said);
    expect(said.join('\n')).toContain(`certutil -user -delstore Root ${print}`);
    expect(existsSync(t.paths.edgeCaCopy)).toBe(false);
    expect(existsSync(t.paths.trustRecord)).toBe(true);

    // the volume is gone now: the authority cannot be read any more
    const gone = new FakeDocker([dockerRunning]);
    const after = { ...t.ctx, docker: gone };
    t.programs.length = 0;
    await runTrust(after, { show: false, remove: true });
    expect(t.programs).toEqual([{ program: 'certutil', args: ['-user', '-delstore', 'Root', print] }]);
  });

  it('control: without the record (and with the volume gone) --remove says what to do instead of running anything', async () => {
    const t = setup('win32');
    removeFile(t.paths.trustRecord, { force: true });
    const gone = new FakeDocker([dockerRunning]);
    let caught: unknown;
    try {
      await runTrust({ ...t.ctx, docker: gone }, { show: false, remove: true });
    } catch (error) {
      caught = error;
    }
    expect((caught as SelfhostError).code).toBe('TRUST_UNAVAILABLE');
    expect((caught as SelfhostError).nextStep).toContain('certmgr.msc');
    expect(t.programs).toEqual([]);
  });

  it('control: a purge of a deployment that never exposed a certificate prints no command', async () => {
    const t = setup('win32');
    removeFile(t.paths.trustRecord, { force: true });
    const said: string[] = [];
    await purge(new FakeDocker([dockerRunning]), t.paths, said);
    expect(said.join('\n')).not.toMatch(/delstore/);
  });

  it('a purge never runs a program: the command is text, run only by --remove, which the founder types', async () => {
    const t = setup('win32');
    await runTrust(t.ctx, { show: false, remove: false });
    t.programs.length = 0;
    await purge(t.docker, t.paths, []);
    expect(t.programs).toEqual([]);
  });
});
