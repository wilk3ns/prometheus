import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SelfhostError } from '../cli/errors.js';
import { IMAGE_ROLES, resolveImages, settingKey } from '../cli/images.js';
import { Settings } from '../cli/settings.js';
import { sourceHash } from '../cli/source-hash.js';
import { FakeDocker, type Responder } from './support/fake-docker.js';

const ID = (n: number): string => `sha256:${n.toString(16).repeat(64)}`;
const PROJECT = 'prometheus-probe-p5c-unit';

/** A Docker with a table of image references and their ids; `build` and `tag` are recorded. */
function docker(images: Record<string, string>): { docker: FakeDocker; built: string[] } {
  const built: string[] = [];
  const responder: Responder = (args) => {
    if (args[0] === 'image' && args[1] === 'inspect') {
      const id = images[args[2] ?? ''];
      return id === undefined ? { code: 1 } : { stdout: `${id}\n` };
    }
    if (args[0] === 'build') {
      const role = args[args.indexOf('--target') + 1] ?? '';
      built.push(role);
      images[`${PROJECT}/${role}:local`] = ID(IMAGE_ROLES.indexOf(role as never) + 5);
      return {};
    }
    return undefined;
  };
  return { docker: new FakeDocker([responder]), built };
}

const ctx = (fake: FakeDocker) => ({ docker: fake, project: PROJECT, say: () => undefined });
const refusal = async (run: Promise<unknown>): Promise<SelfhostError> => {
  try {
    await run;
  } catch (error) {
    if (error instanceof SelfhostError) return error;
    throw error;
  }
  throw new Error('expected a SelfhostError');
};

describe('[T8-P5c] images are built or found, and pinned by digest (IMAGE_DIGEST_CHANGED, IMAGE_MISSING_LOCALLY)', () => {
  it('no image yet: all six are built, edge and web-ssr together with one web build id, and pinned name@sha256', async () => {
    const { docker: fake, built } = docker({});
    const result = await resolveImages(ctx(fake), new Settings(), false);
    expect(built).toEqual([...IMAGE_ROLES]);
    expect(result.pins.core).toBe(`${PROJECT}/core@${ID(5)}`);
    const webBuilds = fake.calls
      .filter(
        (c) =>
          c.args[0] === 'build' && ['edge', 'web-ssr'].includes(c.args[c.args.indexOf('--target') + 1] ?? ''),
      )
      .map((c) => c.args[c.args.indexOf('--build-arg') + 1]);
    expect(webBuilds).toHaveLength(2);
    expect(new Set(webBuilds).size).toBe(1);
  });

  it('images that already exist under their tags are found, not rebuilt', async () => {
    const present = Object.fromEntries(
      IMAGE_ROLES.map((role, index) => [`${PROJECT}/${role}:local`, ID(index + 1)]),
    );
    const { docker: fake, built } = docker(present);
    const result = await resolveImages(ctx(fake), new Settings(), false);
    expect(built).toEqual([]);
    expect(result.pins['ops-api']).toBe(`${PROJECT}/ops-api@${ID(2)}`);
  });

  it('control: the tag was moved to another build since the pin -> IMAGE_DIGEST_CHANGED, nothing built', async () => {
    const pinned = new Settings(
      IMAGE_ROLES.map((role, index) => [settingKey(role), `${PROJECT}/${role}@${ID(index + 1)}`] as const),
    );
    const images: Record<string, string> = {};
    for (const [index, role] of IMAGE_ROLES.entries()) {
      images[`${PROJECT}/${role}@${ID(index + 1)}`] = ID(index + 1);
      images[`${PROJECT}/${role}:local`] = role === 'core' ? ID(9) : ID(index + 1);
    }
    const { docker: fake, built } = docker(images);
    const error = await refusal(resolveImages(ctx(fake), pinned, false));
    expect(error.code).toBe('IMAGE_DIGEST_CHANGED');
    expect(error.nextStep).toContain('--build');
    expect(error.details[0]).toContain(ID(1));
    expect(built).toEqual([]);
  });

  it('control: the pinned image is gone from this computer -> IMAGE_MISSING_LOCALLY', async () => {
    const pinned = new Settings([[settingKey('core'), `${PROJECT}/core@${ID(1)}`]]);
    const { docker: fake } = docker({ [`${PROJECT}/core:local`]: ID(1) });
    expect((await refusal(resolveImages(ctx(fake), pinned, false))).code).toBe('IMAGE_MISSING_LOCALLY');
  });

  it('control: --build adopts the new digests and reports what changed', async () => {
    const pinned = new Settings(
      IMAGE_ROLES.map((role) => [settingKey(role), `${PROJECT}/${role}@${ID(1)}`] as const),
    );
    const { docker: fake, built } = docker({});
    const result = await resolveImages(ctx(fake), pinned, true);
    expect(built).toEqual([...IMAGE_ROLES]);
    expect(result.changed).toHaveLength(IMAGE_ROLES.length);
    expect(result.changed[0]).toContain('->');
  });

  it('[R2 ruling 10] --build takes an image built from these very sources as it is: nothing is built, so nothing that runs it is recreated (control: another source label is built, the web pair together)', async () => {
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    const current = sourceHash(root);
    const labelled = (stale: readonly string[]) => {
      const built: string[] = [];
      const webBuilds: string[] = [];
      const fake = new FakeDocker([
        (args) => {
          if (args[0] === 'image' && args[1] === 'inspect') {
            const role = (args[2] ?? '').split('/')[1]?.split(':')[0] ?? '';
            if (args.join(' ').includes('.Config.Labels'))
              return { stdout: stale.includes(role) ? `${'0'.repeat(64)}\n` : `${current}\n` };
            return { stdout: `${ID(IMAGE_ROLES.indexOf(role as never) + 1)}\n` };
          }
          if (args[0] === 'build') {
            built.push(args[args.indexOf('--target') + 1] ?? '');
            const webBuild = args.find((a) => a.startsWith('WEB_BUILD='));
            if (webBuild !== undefined) webBuilds.push(webBuild);
            return {};
          }
          return undefined;
        },
      ]);
      return { fake, built, webBuilds };
    };
    const unchanged = labelled([]);
    const result = await resolveImages(ctx(unchanged.fake), new Settings(), true);
    expect(unchanged.built).toEqual([]);
    expect(result.pins.core).toBe(`${PROJECT}/core@${ID(IMAGE_ROLES.indexOf('core') + 1)}`);
    const edgeOnly = labelled(['edge']);
    await resolveImages(ctx(edgeOnly.fake), new Settings(), true);
    expect(edgeOnly.built.sort()).toEqual(['edge', 'web-ssr']);
    expect(new Set(edgeOnly.webBuilds)).toEqual(new Set([`WEB_BUILD=${current.slice(0, 12)}`]));
  });
});
