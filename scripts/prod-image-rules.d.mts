export interface ImageViolation {
  readonly code: string;
  readonly path: string;
  readonly detail: string;
}
export declare const CODES: readonly string[];
export declare const DEV_PASSWORD_EXEMPTION: {
  readonly role: string;
  readonly pathPattern: RegExp;
  readonly sha256: string;
};
export declare function checkPath(path: string): ImageViolation[];
export declare function checkContent(entry: {
  role: string;
  path: string;
  sha256: string;
  content: Buffer;
}): ImageViolation[];
export declare function checkConfig(input: {
  config: { User?: string; Env?: string[]; Labels?: Record<string, string> | null };
  pinnedBase: string;
  role?: string;
  pinnedCaddy?: string;
}): ImageViolation[];
export declare function needsContent(path: string): boolean;
export declare const CADDY_DIGEST_LABEL: string;
