import { X509Certificate } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { assertDockerUsable, runCommand, type CommandResult, type Docker } from './docker.js';
import { SelfhostError } from './errors.js';
import { runHelper } from './helper.js';
import { PKI_VOLUME, postgresImage, volumeName, type Paths } from './layout.js';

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

/** The public certificate of the edge CA on the `pki_public` volume, `undefined` when the volume or the file is not there (never initialised, or purged). */
async function readEdgeCa(ctx: Pick<TrustContext, 'docker' | 'project'>): Promise<string | undefined> {
  // asked first: mounting a volume that does not exist would CREATE it, and the next `init` would find a volume it did not make
  const volume = await ctx.docker.run(['volume', 'inspect', volumeName(ctx.project, PKI_VOLUME)]);
  if (volume.code !== 0) return undefined;
  const result = await runHelper(ctx.docker, {
    project: ctx.project,
    image: postgresImage(),
    entrypoint: 'sh',
    args: ['-c', 'cat /vol/pki_public/edge-ca.pem'],
    mounts: [{ volume: PKI_VOLUME, readOnly: true }],
    writes: false,
  });
  return result.code === 0 && result.stdout.includes('BEGIN CERTIFICATE') ? result.stdout : undefined;
}

async function exportEdgeCa(ctx: TrustContext): Promise<string> {
  const pem = await readEdgeCa(ctx);
  if (pem === undefined)
    throw new SelfhostError(
      'SELFHOST_NOT_INITIALISED',
      'The edge certificate authority does not exist yet.',
      'Run pnpm selfhost:init first.',
    );
  return pem;
}

/** What the last `trust` exported, kept outside every volume: public information (a thumbprint), no secret. */
export function readTrustRecord(paths: Paths): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(paths.trustRecord, 'utf8')) as { thumbprint?: unknown };
    return typeof parsed.thumbprint === 'string' && /^[0-9A-F]{40}$/.test(parsed.thumbprint)
      ? parsed.thumbprint
      : undefined;
  } catch {
    return undefined;
  }
}

function writeTrustRecord(paths: Paths, project: string, print: string, now: Date): void {
  mkdirSync(dirname(paths.trustRecord), { recursive: true });
  writeFileSync(
    paths.trustRecord,
    `${JSON.stringify({ project, thumbprint: print, recordedAt: now.toISOString() }, null, 2)}\n`,
  );
}

/**
 * What a purge tells the founder about Windows: the exact command that removes the certificate of the deployment that is about to disappear (from its CA on the volume, else from the record the last
 * `trust` left), so a certificate that was trusted never stays behind unnamed. Nothing is run. Empty when no certificate is known.
 */
export async function purgeTrustNote(
  ctx: Pick<TrustContext, 'docker' | 'project' | 'paths'>,
): Promise<string[]> {
  const pem = await readEdgeCa(ctx);
  const print = pem === undefined ? readTrustRecord(ctx.paths) : thumbprint(pem);
  if (print === undefined) return [];
  return [
    "If you trusted this deployment's certificate in Windows, it stays there after the erase. Remove it with:",
    `  ${trustCommands(ctx.paths.edgeCaCopy, print).remove}`,
    '(pnpm selfhost:trust --remove runs the same command from the thumbprint it recorded.)',
  ];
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
  // after a purge the authority is gone with its volume: --remove then goes by the thumbprint the last trust recorded
  const pem = options.remove ? await readEdgeCa(ctx) : await exportEdgeCa(ctx);
  const recorded = readTrustRecord(ctx.paths);
  if (pem === undefined && recorded === undefined)
    throw new SelfhostError(
      'TRUST_UNAVAILABLE',
      'There is no certificate of this deployment to remove: this tool never trusted one, or the record of it is gone.',
      'If you added it to Windows yourself, remove it in certmgr.msc (Trusted Root Certification Authorities, the entry named Prometheus self-hosted edge CA).',
    );
  if (pem !== undefined) {
    mkdirSync(dirname(ctx.paths.edgeCaCopy), { recursive: true });
    writeFileSync(ctx.paths.edgeCaCopy, pem);
  }
  // the record is what `--remove` reads once the volume is gone; it follows the certificate that was last exported (not on --remove: that only reads it)
  const print = options.remove ? (recorded ?? thumbprint(pem ?? '')) : thumbprint(pem ?? '');
  if (!options.remove) writeTrustRecord(ctx.paths, ctx.project, print, new Date());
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
