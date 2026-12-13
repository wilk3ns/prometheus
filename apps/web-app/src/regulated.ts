import { copyString, isCopyKey, type CopyKey } from '@prometheus/copy/strings';
import { problemMessage, type FailureLike } from '@prometheus/ui-tokens/problem';
import { locale } from './locale';

/**
 * COPY-U1, verbatim from `@prometheus/copy`, in the display language: consent, minor notice, EU-27, the analytics label, deletion.
 * Never composed, never shortened: a missing key is an UPSTREAM flag, not a string written here.
 */
export function regulated(key: CopyKey): string {
  return copyString(locale.value, key);
}

export type FailureText = { readonly title: string; readonly body: string };

/** A failure as the two lines a screen shows: regulated outcomes verbatim from COPY-U1, everything else from the problem presenter. */
export function failureText(failure: FailureLike): FailureText | null {
  const message = problemMessage(failure, locale.value);
  if (message === null) return null;
  const keys = message.copyKeys;
  if (keys !== null && isCopyKey(keys.body)) {
    const title = keys.title !== undefined && isCopyKey(keys.title) ? regulated(keys.title) : message.title;
    return { title, body: regulated(keys.body) };
  }
  return { title: message.title, body: message.body };
}
