import type { Docker } from './docker.js';
import { SelfhostError } from './errors.js';
import { DOCKERFILE, REPO_ROOT } from './layout.js';
import { lastLines } from './redact.js';
import type { Settings } from './settings.js';
import { SOURCE_HASH_LABEL, sourceHash } from './source-hash.js';

export const IMAGE_ROLES = [
  'core',
  'ops-api',
  'migrate',
  'edge',
  'web-ssr',
  'doc-sandbox',
  'wiki-curator',
  'curator-net',
] as const;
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

async function build(ctx: ImageContext, role: ImageRole, webBuild: string, source: string): Promise<string> {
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
    // what this image was built from, compared by `assertImagesCurrent` (a label does not change a layer, so the build cache is not disturbed)
    '--label',
    `${SOURCE_HASH_LABEL}=${source}`,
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
 * Builds or finds the eight images and returns their references pinned by DIGEST. Without `--build` it never builds over an existing deployment: an image the settings pinned must still exist
 * (`IMAGE_MISSING_LOCALLY`) and the tag must still point at it (`IMAGE_DIGEST_CHANGED`: someone rebuilt it; adopting that is a decision, `--build`). With `--build` only what is OUTDATED is built: an
 * image whose source label is the hash of the sources on this computer now is what a build would produce, so it is taken as it is and nothing that runs it is recreated (R2 ruling 10).
 */
export async function resolveImages(
  ctx: ImageContext,
  settings: Settings,
  rebuild: boolean,
  root: string = REPO_ROOT,
): Promise<ResolvedImages> {
  const ids = new Map<ImageRole, string>();
  const changed: string[] = [];
  const toBuild = new Set<ImageRole>();
  let hashed: string | undefined;
  const source = (): string => (hashed ??= sourceHash(root));
  for (const role of IMAGE_ROLES) {
    const local = await imageId(ctx.docker, localTag(ctx.project, role));
    if (rebuild) {
      if (local !== undefined && (await builtFrom(ctx.docker, localTag(ctx.project, role))) === source())
        ids.set(role, local);
      else toBuild.add(role);
      continue;
    }
    const pinned = settings.get(settingKey(role));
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
  for (const role of IMAGE_ROLES) {
    if (toBuild.has(role)) {
      // the web build identity is the sources' own: the same sources give the same two images
      ids.set(role, await build(ctx, role, source().slice(0, 12), source()));
    }
    const id = ids.get(role) ?? '';
    const previous = settings.get(settingKey(role));
    if (previous !== undefined && previous !== '' && !previous.endsWith(`@${id}`))
      changed.push(`${role}: ${previous.split('@')[1]?.slice(0, 19) ?? '?'} -> ${id.slice(0, 19)}`);
  }
  const pins = Object.fromEntries(
    IMAGE_ROLES.map((role) => [role, `${repository(ctx.project, role)}@${ids.get(role) ?? ''}`]),
  ) as Record<ImageRole, string>;
  return { pins, changed };
}

/** The source hash an image was built from, `''` when it carries none (built before the label existed), `undefined` when the image is not on this computer. */
async function builtFrom(docker: Docker, reference: string): Promise<string | undefined> {
  const result = await docker.run([
    'image',
    'inspect',
    reference,
    '--format',
    `{{ index .Config.Labels "${SOURCE_HASH_LABEL}" }}`,
  ]);
  if (result.code !== 0) return undefined;
  const label = result.stdout.trim();
  return /^[0-9a-f]{64}$/.test(label) ? label : '';
}

/**
 * R1 S-4, before anything is started: the images this deployment would start (the pinned ones, else the local tags) must have been built from the sources that are on this computer now. After
 * an update of the program they were not, and the old images met the new settings in a restart loop. The refusal is one sentence (it names the roles) and the command: `up --build`; no hash is printed. An image that does not exist yet
 * is not outdated (it is built); `--build` skips the check because it rebuilds.
 */
export async function assertImagesCurrent(
  ctx: ImageContext,
  settings: Settings,
  root: string = REPO_ROOT,
): Promise<void> {
  const current = sourceHash(root);
  const stale: string[] = [];
  for (const role of IMAGE_ROLES) {
    const pinned = settings.get(settingKey(role));
    const reference = pinned !== undefined && pinned !== '' ? pinned : localTag(ctx.project, role);
    const was = await builtFrom(ctx.docker, reference);
    if (was === undefined || was === current) continue;
    stale.push(role);
  }
  if (stale.length > 0)
    throw new SelfhostError(
      'IMAGES_OUTDATED',
      `The program was updated, but the images of this deployment (${stale.join(', ')}) were built from an older version, so they would not start correctly with the new settings.`,
      'Run pnpm selfhost:up --build: it builds the images again (a few minutes) and starts the deployment. Your data is not affected. Nothing was started.',
    );
}
