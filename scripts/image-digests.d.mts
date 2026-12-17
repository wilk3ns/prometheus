export declare const ROLES: readonly string[];
export declare function buildDigestRecord(input: {
  commit: string;
  packageManager: string;
  bases: Record<string, string>;
  images: Record<string, { reference: string; id: string }>;
}): {
  format: number;
  commit: string;
  packageManager: string;
  bases: Record<string, string>;
  images: Record<string, { reference: string; id: string }>;
};
