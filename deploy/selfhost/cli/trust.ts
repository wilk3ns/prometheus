import { X509Certificate } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { assertDockerUsable, runCommand, type CommandResult, type Docker } from './docker.js';
import { SelfhostError } from './errors.js';
import { runHelper } from './helper.js';
import { PKI_VOLUME, postgresImage, type Paths } from './layout.js';

/**
 * The OPTIONAL Windows trust step, separate from everything else and run only by the founder. The browser warning on a rehearsal is expected and harmless; trusting the stack's EDGE certificate
 * authority removes it. That authority is name-constrained to the deployment's own domain (it can vouch for nothing else) and its private key never leaves the `init_state` volume: only its public
 * certificate is copied out. It touches the current user's certificate store only (no administrator rights), never the hosts file, the firewall or any Windows setting.
 */
export interface TrustContext {
  readonly docker: Docker;
  readonly project: string;
  readonly paths: Paths;
  readonly say: (line: string) => void;
  /** Tests inject a recorder; the real one runs `certutil`. */
  readonly runProgram?: (program: string, args: readonly string[]) => Promise<CommandResult>;
  readonly platform?: NodeJS.Platform;
}

export interface TrustOptions {
  /** Only explain: copy the public certificate out and print the exact command, change nothing. */
  readonly show: boolean;
  readonly remove: boolean;
}

/** The SHA-1 thumbprint `certutil` addresses a certificate by (hex, no colons). */
export function thumbprint(pem: string): string {
  return new X509Certificate(pem).fingerprint.replace(/:/g, '');
}

async function exportEdgeCa(ctx: TrustContext): Promise<string> {
  const result = await runHelper(ctx.docker, {
    project: ctx.project,
    image: postgresImage(),
    entrypoint: 'sh',
    args: ['-c', 'cat /vol/pki_public/edge-ca.pem'],
    mounts: [{ volume: PKI_VOLUME, readOnly: true }],
    writes: false,
  });
  if (result.code !== 0 || !result.stdout.includes('BEGIN CERTIFICATE'))
    throw new SelfhostError(
      'SELFHOST_NOT_INITIALISED',
      'The edge certificate authority does not exist yet.',
      'Run pnpm selfhost:init first.',
    );
  return result.stdout;
}

export function trustCommands(file: string, print: string): { add: string; remove: string } {
  return {
    add: `certutil -user -addstore Root "${file}"`,
    remove: `certutil -user -delstore Root ${print}`,
  };
}

export async function runTrust(ctx: TrustContext, options: TrustOptions): Promise<void> {
  const platform = ctx.platform ?? process.platform;
  await assertDockerUsable(ctx.docker);
  const pem = await exportEdgeCa(ctx);
  mkdirSync(dirname(ctx.paths.edgeCaCopy), { recursive: true });
  writeFileSync(ctx.paths.edgeCaCopy, pem);
  const print = thumbprint(pem);
  const commands = trustCommands(ctx.paths.edgeCaCopy, print);
  if (options.show) {
    ctx.say('This is optional. The warning your browser shows on a rehearsal is expected and harmless.');
    ctx.say(
      "Trusting the certificate authority below removes the warning for this deployment's own names only:",
    );
    ctx.say(
      'it is limited to *.prometheusedu.localhost-style names of this deployment, and its private key never leaves Docker.',
    );
    ctx.say(`  certificate file   ${ctx.paths.edgeCaCopy}  (public certificate only)`);
    ctx.say(`  thumbprint (SHA-1) ${print}`);
    ctx.say('To trust it, run (Windows asks you to confirm; no administrator rights are used):');
    ctx.say(`  pnpm selfhost:trust            which runs   ${commands.add}`);
    ctx.say('To undo it later:');
    ctx.say(`  pnpm selfhost:trust --remove   which runs   ${commands.remove}`);
    return;
  }
  if (platform !== 'win32')
    throw new SelfhostError(
      'TRUST_UNAVAILABLE',
      'Trusting the certificate is automated on Windows only.',
      `Import ${ctx.paths.edgeCaCopy} into your system's trusted authorities yourself, or just accept the browser warning.`,
    );
  const run =
    ctx.runProgram ??
    ((program: string, args: readonly string[]): Promise<CommandResult> => runCommand(program, args));
  const args = options.remove
    ? ['-user', '-delstore', 'Root', print]
    : ['-user', '-addstore', 'Root', ctx.paths.edgeCaCopy];
  const result = await run('certutil', args);
  if (result.code !== 0)
    throw new SelfhostError(
      'TRUST_UNAVAILABLE',
      options.remove ? 'Windows could not remove the certificate.' : 'Windows did not add the certificate.',
      'If you cancelled the confirmation window, run the command again and choose Yes; otherwise accept the browser warning.',
      result.stdout
        .split(/\r?\n/)
        .filter((l) => l.trim() !== '')
        .slice(-4),
    );
  ctx.say(
    options.remove
      ? 'The certificate was removed from your trusted authorities.'
      : 'The certificate is now trusted for your Windows user. Restart your browser.',
  );
}
