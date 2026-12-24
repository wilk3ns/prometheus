import { sha256Hex } from '@prometheus/api-client';
import { copyString, isCopyKey } from '@prometheus/copy/strings';
import type { CompletionForm } from '../data';
import type { Locale } from '../locale';

export const MINOR_NOTICE = 'auth.signup.minor_notice';

/** Whether `expected` (the server's hash) is the SHA-256 of the COPY-U1 text this app shows for `key`. */
export async function bindsText(shown: Locale, key: string, expected: string | undefined): Promise<boolean> {
  return expected !== undefined && isCopyKey(key) && (await sha256Hex(copyString(shown, key))) === expected;
}

/** The hash an acknowledgement of the minor notice sends: the server's, once proved to be of the text on screen; `null` on any drift. */
export async function minorNoticeHash(form: CompletionForm, shown: Locale): Promise<string | null> {
  if (form.locale !== shown || form.minor_notice_copy_key !== MINOR_NOTICE) return null;
  return (await bindsText(shown, MINOR_NOTICE, form.minor_notice_copy_sha256))
    ? form.minor_notice_copy_sha256
    : null;
}
