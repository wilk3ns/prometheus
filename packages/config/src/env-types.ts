import { isAbsolute } from 'node:path';
import { z } from 'zod';

/** Small zod building blocks shared by the per-concern config modules. */
export const Port = z.coerce.number().int().min(1).max(65535);
export const AbsolutePath = z.string().refine((p) => isAbsolute(p), { message: 'must be an absolute path' });
export const HttpUrl = z.url({ protocol: /^https?$/ });
export const HttpsUrl = z.url({ protocol: /^https$/ });

/** A comma-separated list of non-empty ids (client ids, hostnames), at least one. */
export const CsvIds = z
  .string()
  .transform((v) =>
    v
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s !== ''),
  )
  .pipe(z.array(z.string().min(1).max(256)).min(1));

/** Treats an empty value as unset (a template line `KEY=` means "not set"). */
export function withoutEmpty(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && v !== '') out[k] = v;
  return out;
}
