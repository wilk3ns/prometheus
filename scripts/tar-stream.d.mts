export interface TarEntry {
  readonly path: string;
  readonly type: string;
  readonly size: number;
  readonly content: Buffer | undefined;
}
export declare function readTar(
  source: AsyncIterable<Buffer>,
  wantContent: (path: string, type: string, size: number) => boolean,
): AsyncGenerator<TarEntry>;
