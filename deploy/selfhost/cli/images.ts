import { randomBytes } from 'node:crypto';
import type { Docker } from './docker.js';
import { SelfhostError } from './errors.js';
import { DOCKERFILE, REPO_ROOT } from './layout.js';
import { lastLines } from './redact.js';
import type { Settings } from './settings.js';

export const IMAGE_ROLES = ['core', 'ops-api', 'migrate', 'edge', 'web-ssr'] as const;
export type ImageRole = (typeof IMAGE_ROLES)[number];

/** `edge` and `web-ssr` carry the same web build (`IMAGE_WEB_BUILD_MISMATCH` is a prod-image-check code), so they are always built together. */
const WEB_ROLES: readonly ImageRole[] = ['edge', 'web-ssr'];

export const settingKey = (role: ImageRole): string =>
  `PROMETHEUS_${role.toUpperCase().replace(/-/g, '_')}_IMAGE`;
/** The images are named after the project, so a second project (the tests' probe projects) never shares or moves another one's tags. */
const repository = (project: string, role: ImageRole): string => `${project}/${role}`;
export const localTag = (project: string, role: ImageRole): string => `${repository(project, role)}:local`;

/** The id of a local image reference, or `undefined` when Docker has none. */
async function imageId(docker: Docker, reference: string): Promise<string | undefined> {
  const result = await docker.run(['image', 'inspect', reference, '--format', '{{.Id}}']);
  const id = result.stdout.trim();
  return result.code === 0 && /^sha256:[0-9a-f]{64}$/.test(id) ? id : undefined;
}

export interface ImageContext {
  readonly docker: Docker;
  readonly project: string;
  readonly say: (line: string) => void;
}

export interface ResolvedImages {
  readonly pins: Readonly<Record<ImageRole, string>>;
  /** Roles whose digest is not the one the settings pinned (for the report). */
  readonly changed: readonly string[];
}

async function build(ctx: ImageContext, role: ImageRole, webBuild: string): Promise<string> {
  ctx.say(
    `Building the ${role} image (the first build takes several minutes; later ones reuse what has not changed)...`,
  );
  const args = [
    'build',
    '-f',
    DOCKERFILE,
    '--target',
    role,
    ...(WEB_ROLES.includes(role) ? ['--build-arg', `WEB_BUILD=${webBuild}`] : []),
    '-t',
    localTag(ctx.project, role),
    REPO_ROOT,
  ];
  const tail: string[] = [];
  const result = await ctx.docker.run(args, {
    onOutput: (line) => {
      tail.push(line);
      if (tail.length > 60) tail.shift();
    },
  });
  const id = await imageId(ctx.docker, localTag(ctx.project, role));
  if (result.code !== 0 || id === undefined)
    throw new SelfhostError(
      'IMAGE_BUILD_FAILED',
      `The ${role} image could not be built.`,
      "Check your internet connection (the build downloads the project's packages) and that Docker Desktop has free disk space, then run pnpm selfhost:up --build again.",
      lastLines(tail.join('\n'), 20),
    );
  // keep this build reachable by its own digest even after `:local` moves on
  await ctx.docker.run([
    'tag',
    localTag(ctx.project, role),
    `${repository(ctx.project, role)}:${id.slice(7, 19)}`,
  ]);
  return id;
}

/**
 * Builds or finds the five images and returns their references pinned by DIGEST. Without `--build` it never builds over an existing deployment: an image the settings pinned must still exist
 * (`IMAGE_MISSING_LOCALLY`) and the tag must still point at it (`IMAGE_DIGEST_CHANGED`: someone rebuilt it; adopting that is a decision, `--build`).
 */
export async function resolveImages(
  ctx: ImageContext,
  settings: Settings,
  rebuild: boolean,
): Promise<ResolvedImages> {
  const ids = new Map<ImageRole, string>();
  const changed: string[] = [];
  const toBuild = new Set<ImageRole>();
  for (const role of IMAGE_ROLES) {
    if (rebuild) {
      toBuild.add(role);
      continue;
    }
    const pinned = settings.get(settingKey(role));
    const local = await imageId(ctx.docker, localTag(ctx.project, role));
    if (pinned !== undefined && pinned !== '') {
      const pinnedId = await imageId(ctx.docker, pinned);
      if (pinnedId === undefined)
        throw new SelfhostError(
          'IMAGE_MISSING_LOCALLY',
          `The ${role} image this deployment was started with is no longer on this computer.`,
          'Run pnpm selfhost:up --build to build it again. Your data is not affected.',
        );
      if (local !== undefined && local !== pinnedId)
        throw new SelfhostError(
          'IMAGE_DIGEST_CHANGED',
          `The ${role} image has been rebuilt since this deployment was started, so it is no longer the one that was pinned.`,
          'Run pnpm selfhost:up --build to move the deployment to the new image, or rebuild nothing and run this command again.',
          [`pinned: ${pinned}`, `now:    ${repository(ctx.project, role)}@${local}`],
        );
      ids.set(role, pinnedId);
    } else if (local !== undefined) ids.set(role, local);
    else toBuild.add(role);
  }
  if (WEB_ROLES.some((role) => toBuild.has(role))) for (const role of WEB_ROLES) toBuild.add(role);
  const webBuild = randomBytes(6).toString('hex');
  for (const role of IMAGE_ROLES) {
    if (!toBuild.has(role)) continue;
    const id = await build(ctx, role, webBuild);
    const previous = settings.get(settingKey(role));
    if (previous !== undefined && previous !== '' && !previous.endsWith(`@${id}`))
      changed.push(`${role}: ${previous.split('@')[1]?.slice(0, 19) ?? '?'} -> ${id.slice(0, 19)}`);
    ids.set(role, id);
  }
  const pins = Object.fromEntries(
    IMAGE_ROLES.map((role) => [role, `${repository(ctx.project, role)}@${ids.get(role) ?? ''}`]),
  ) as Record<ImageRole, string>;
  return { pins, changed };
}
