/**
 * R4c M-24 (pure; read by config.ts and the upload-origin fitness): the one origin a document PUT may reach, as configured in the runtime config (`origins.blob`).
 * A bare origin, `https` unless the build is the local-adapter one; anything else (or nothing) is `null` and refuses every PUT. */
export function uploadOriginOf(value: string | undefined, adapters: 'prod' | 'local'): string | null {
  const raw = value ?? (adapters === 'local' ? 'http://localhost:9000' : undefined);
  if (raw === undefined || !/^https?:\/\/[a-z0-9.-]+(:\d+)?$/.test(raw)) return null;
  if (!raw.startsWith('https://') && adapters !== 'local') return null;
  return raw;
}
