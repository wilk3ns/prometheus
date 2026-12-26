export interface ImageViolation {
  readonly code: string;
  readonly rule: string;
  readonly path: string;
  readonly detail: string;
}
export interface ImageAllowlist {
  readonly format: number;
  readonly neverExported: readonly string[];
  readonly packages: Readonly<Record<string, { readonly dist: readonly string[] }>>;
}
export interface ImageRule {
  readonly id: string;
  readonly code: string;
  readonly scope: 'any' | 'edge' | 'web-ssr';
}
export interface ImageEntry {
  readonly cmd: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly oneShots?: readonly string[];
}
export interface RealBase {
  readonly layers: readonly string[];
  readonly entrypoint: readonly string[] | null;
  readonly env: readonly string[];
}
export declare const IMAGE_ALLOWLIST: ImageAllowlist;
export declare const RULES: readonly ImageRule[];
export declare const RULE_IDS: readonly string[];
export declare const CODES: readonly string[];
export declare const MAX_SCANNED_BYTES: number;
export declare function rulesOfScope(scope: ImageRule['scope']): string[];
export declare const DEV_PASSWORD_EXEMPTION: {
  readonly role: string;
  readonly pathPattern: RegExp;
  readonly sha256: string;
};
export declare function checkPath(path: string, role?: string, allowlist?: ImageAllowlist): ImageViolation[];
export declare function checkOneShots(input: {
  entry: ImageEntry | undefined;
  paths: Iterable<string>;
}): ImageViolation[];
export declare function checkSize(input: { path: string; size: number }): ImageViolation[];
export declare function checkContent(entry: {
  role: string;
  path: string;
  sha256: string;
  content: Buffer;
}): ImageViolation[];
export declare function checkConfig(input: {
  config: {
    User?: string;
    Env?: string[];
    Labels?: Record<string, string> | null;
    Entrypoint?: readonly string[] | null;
    Cmd?: readonly string[] | null;
  };
  pinnedBase: string;
  role?: string;
  pinnedCaddy?: string;
  entry?: ImageEntry;
  base?: RealBase;
  layers?: readonly string[];
}): ImageViolation[];
export declare function checkCaddyBinary(input: {
  actual: string | undefined;
  expected: string;
}): ImageViolation[];
export declare function needsContent(path: string): boolean;
export declare const CADDY_DIGEST_LABEL: string;
export declare const WEB_BUILD_LABEL: string;
export declare const WEB_BUILD_ID_PATH: string;
export declare function checkWebBuildPair(input: {
  edge: { label: string | undefined; id: string | undefined };
  ssr: { label: string | undefined; id: string | undefined };
}): ImageViolation[];
export declare const ROLE_ONLY_CODES: readonly string[];
export interface LayerFile {
  readonly size: number;
  readonly sha256: string | undefined;
}
export interface LayerFinding extends LayerFile {
  readonly path: string;
  readonly rule: string;
}
export interface LayerSummary {
  readonly files: Map<string, LayerFile>;
  readonly removed: string[];
  readonly opaque: string[];
  readonly findings: LayerFinding[];
}
export declare function keyMaterialRules(entry: {
  role: string;
  path: string;
  size: number;
  content: Buffer | undefined;
}): string[];
export declare function newLayerSummary(): LayerSummary;
export declare function addLayerEntry(
  summary: LayerSummary,
  entry: { role: string; path: string; type: string; size: number; content: Buffer | undefined },
): void;
export declare function checkLayerResidue(input: { layers: readonly LayerSummary[] }): ImageViolation[];
