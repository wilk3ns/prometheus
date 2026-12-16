import { VENDOR_ADAPTERS } from './config';

/**
 * External links the server hands the portal (official portal URLs, presigned download links, the Telegram deep link). ENG-T7 1.1 item 4:
 * a URL becomes a link only when it is `https` without credentials (`safeHttpsHref`), and opens with `rel="noopener noreferrer"`.
 * The one exception is the local edge's object store (MinIO on `http://localhost`), allowed only in the build with the local adapters,
 * so a deployable bundle never links plain http.
 */
export function safeHttpsHref(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 4096) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username !== '' || url.password !== '') return null;
  if (url.protocol === 'https:') return url.href;
  if (VENDOR_ADAPTERS === 'local' && url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname))
    return url.href;
  return null;
}

const LOCAL_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1']);

/**
 * M-B5 N-AD: a presigned DOWNLOAD link (Stage 6 pack, Stage 8 archive) must be on the document store's origin (the configured
 * `vaultUploadOrigin()`, the same store the uploads go to), not any https host; `null` otherwise.
 */
export function storageHref(value: unknown, storageOrigin: string | null): string | null {
  const href = safeHttpsHref(value);
  if (href === null || storageOrigin === null) return null;
  return new URL(href).origin === storageOrigin ? href : null;
}

/**
 * The Telegram deep link of `POST /account/telegram-link`: only `https://t.me/<bot>?start=<token>` is opened, and only for the deployment's
 * own bot (`telegramBot` of the runtime config).
 */
export function telegramDeepLink(value: unknown, bot: string): string | null {
  const href = safeHttpsHref(value);
  if (href === null) return null;
  const url = new URL(href);
  if (url.protocol !== 'https:' || url.hostname !== 't.me') return null;
  if (!/^\/[A-Za-z0-9_]{5,32}$/.test(url.pathname) || url.pathname !== `/${bot}`) return null;
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(url.searchParams.get('start') ?? '')) return null;
  return href;
}
