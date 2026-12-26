/** `erasures-<YYYYMMDDTHHMMSSZ>.enc`: the instant of an export is part of its name, so its age is known without opening it. */
const NAME = /^erasures-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z\.enc$/;

/** The instant in the name of an export (ISO 8601, UTC), or `undefined` when `name` is not one. */
export function erasuresExportInstant(name: string): string | undefined {
  const [, year, month, day, hour, minute, second] = NAME.exec(name) ?? [];
  if (year === undefined) return undefined;
  const iso = `${year}-${month ?? ''}-${day ?? ''}T${hour ?? ''}:${minute ?? ''}:${second ?? ''}.000Z`;
  return Number.isNaN(Date.parse(iso)) ? undefined : iso;
}

export type ErasuresExportRefusal = 'ERASURES_EXPORT_EXISTS' | 'ERASURES_EXPORT_NAME_INVALID';

export class ErasuresExportRefusedError extends Error {
  override readonly name = 'ErasuresExportRefusedError';
  constructor(
    readonly code: ErasuresExportRefusal,
    readonly exportName: string,
  ) {
    super(`${code}: ${exportName}`);
  }
}

export function assertErasuresExportName(name: string): void {
  if (erasuresExportInstant(name) === undefined)
    throw new ErasuresExportRefusedError('ERASURES_EXPORT_NAME_INVALID', name);
}

export interface ErasuresExport {
  readonly name: string;
  readonly createdAt: string;
}

/** The exports among `names`, oldest first: what `list` of every adapter answers. */
export function erasuresExportsOf(names: Iterable<string>): readonly ErasuresExport[] {
  return [...names]
    .flatMap((name) => {
      const createdAt = erasuresExportInstant(name);
      return createdAt === undefined ? [] : [{ name, createdAt }];
    })
    .sort((a, b) => (a.name < b.name ? -1 : 1));
}

/**
 * Where the exports of the erasure ledger are kept (T8 P17.3): outside the database they protect, so a restored database can be told who was erased after its backup. An export is written once and never
 * replaced, and the port deletes nothing: old ones go by the retention rule of the deployment.
 */
export interface ErasuresExportStorePort {
  /** Create-only: an existing name rejects with `ERASURES_EXPORT_EXISTS`. */
  put(name: string, bytes: Uint8Array): Promise<void>;
  /** Only names of the pattern, ascending. */
  list(): Promise<readonly ErasuresExport[]>;
  get(name: string): Promise<Uint8Array>;
}
