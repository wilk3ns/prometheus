import { SUBMIT_CONFIRMATION_COPY_KEY, type SubmitConfirmation } from '@prometheus/contracts';
import { copySha256 } from '@prometheus/copy';

/** The checkbox `POST /applications/:id/mark-submitted` is refused without: the verbatim COPY-U1 text's hash, recomputed from the registry. */
export const submitConfirmation = (locale: 'az' | 'ru' | 'en' = 'en'): SubmitConfirmation => ({
  copy_key: SUBMIT_CONFIRMATION_COPY_KEY,
  copy_sha256: copySha256(locale, SUBMIT_CONFIRMATION_COPY_KEY),
  locale,
});
