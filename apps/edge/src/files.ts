import { readFileSync, statSync } from 'node:fs';

/** What the plan needs to know about a file input: that it is a regular file, its permission bits, and its text. Injected so the rules are testable without a disk. */
export interface FileProbe {
  inspect(path: string): { readonly isFile: boolean; readonly mode: number } | undefined;
  read(path: string): string | undefined;
}

export const nodeFiles: FileProbe = {
  inspect(path) {
    try {
      const s = statSync(path);
      return { isFile: s.isFile(), mode: s.mode & 0o777 };
    } catch {
      return undefined;
    }
  },
  read(path) {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return undefined;
    }
  },
};
