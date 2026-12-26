import { access, open, readFile, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ErasuresExportRefusedError,
  assertErasuresExportName,
  erasuresExportsOf,
  type ErasuresExport,
  type ErasuresExportStorePort,
} from '@prometheus/infra-ports';

const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

/** The exports in a folder of the host (self-hosted). The folder must exist: a missing one is a mount that failed, not an empty store. */
export class FsErasuresExportStore implements ErasuresExportStorePort {
  constructor(private readonly dir: string) {}

  /**
   * Written beside its name and renamed, so a name is never half a file. The exclusive `.partial` comes FIRST and the look for the name after it: of two writers of one name the second finds either the
   * partial or the finished file. A partial left by a crash is one instant's name, which no later export has.
   */
  async put(name: string, bytes: Uint8Array): Promise<void> {
    assertErasuresExportName(name);
    const path = join(this.dir, name);
    const partial = `${path}.partial`;
    const file = await open(partial, 'wx').catch((error: unknown) => {
      if (codeOf(error) === 'EEXIST') throw new ErasuresExportRefusedError('ERASURES_EXPORT_EXISTS', name);
      throw error;
    });
    try {
      if (await exists(path)) throw new ErasuresExportRefusedError('ERASURES_EXPORT_EXISTS', name);
      await file.writeFile(bytes);
      await file.sync();
      await file.close();
      await rename(partial, path);
    } catch (error) {
      await file.close().catch(() => undefined);
      await rm(partial, { force: true });
      throw error;
    }
  }

  async list(): Promise<readonly ErasuresExport[]> {
    return erasuresExportsOf(await readdir(this.dir));
  }

  async get(name: string): Promise<Uint8Array> {
    assertErasuresExportName(name);
    return readFile(join(this.dir, name));
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return false;
    throw error;
  }
}
