export declare function entryName(file: string): string;
export declare function prunePackage(
  dir: string,
  allowlist: {
    readonly neverExported: readonly string[];
    readonly packages: Readonly<Record<string, { readonly dist: readonly string[] }>>;
  },
): { name: string; removedExports: string[]; removedEntries: string[] };
