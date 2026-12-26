import { failureView } from '@prometheus/api-client';
import type { FailureLike } from '@prometheus/ui-tokens/problem';
import { useEffect, useRef, useState } from 'preact/hooks';
import { onForget } from '../forget';
import { locale } from '../locale';
import { Modal } from '../portal/Modal';
import { failureText, regulated } from '../regulated';
import { requestEssayReview, type EssayReviewView } from './api';
import { APPS_COPY } from './copy';

/** One Idempotency-Key per document and application for this tab: a reopened sheet or a retry never spends a second review. */
const keys = new Map<string, string>();
onForget(() => keys.clear());
const keyFor = (documentId: string, applicationId: string): string => {
  const id = `${documentId}:${applicationId}`;
  let key = keys.get(id);
  if (key === undefined) {
    key = crypto.randomUUID();
    keys.set(id, key);
  }
  return key;
};

/**
 * The read-only essay review sheet (ENG-T7 M-B item 4 "Essay Review margin-comments sheet"; no mockup draws it, so it is the mockup's modal
 * grammar `.modal-backdrop` > `.modal-panel` with the portal's tags and rows). The review is the server's (`POST /documents/:id/essay-review`
 * on the VALIDATED draft; the same draft again is answered from the stored review at no cost): comments quote the student's own words and
 * never rewrite them. Every model-written string is rendered as text (no HTML). Nothing of the essay or the review reaches telemetry.
 */
export function EssayReview(props: {
  readonly documentId: string;
  readonly applicationId: string;
  readonly title: string;
  readonly returnFocus: HTMLElement | null;
  readonly onClose: () => void;
}) {
  const copy = APPS_COPY[locale.value];
  const [review, setReview] = useState<EssayReviewView | null>(null);
  const [failure, setFailure] = useState<FailureLike | null>(null);
  const live = useRef(true);

  const load = (): void => {
    setFailure(null);
    requestEssayReview(
      props.documentId,
      props.applicationId,
      keyFor(props.documentId, props.applicationId),
    ).then(
      (view) => {
        if (live.current) setReview(view);
      },
      (error: unknown) => {
        if (live.current) setFailure(failureView(error));
      },
    );
  };

  useEffect(() => {
    live.current = true;
    load();
    return () => {
      live.current = false;
    };
    // once per opened sheet
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const text = failure === null ? null : failureText(failure);
  return (
    <Modal
      id="essayReviewModal"
      labelledBy="essayReviewTitle"
      panelClass="modal-essay"
      returnFocus={props.returnFocus}
      onClose={props.onClose}
    >
      <div class="modal-head">
        <div>
          <span class="mono-tag-cobalt" data-copy-pending="apps-state">
            {copy.essayTag}
          </span>
          <h2 class="modal-title" id="essayReviewTitle" data-copy-pending="apps-state">
            {`${copy.essayTitle} · ${props.title}`}
          </h2>
        </div>
        <button
          type="button"
          class="icon-btn-light modal-close-x"
          aria-label={copy.essayClose}
          onClick={props.onClose}
        >
          ✕
        </button>
      </div>

      {/* EU AI Act Art. 50 (COPY-U1): on the sheet from the moment it opens, whatever the review's state */}
      <p class="app-issue essay-disclosure" role="note">
        {regulated('essay.ai_disclosure')}
      </p>

      {review === null && failure === null && (
        <p class="essay-state" role="status" data-copy-pending="apps-state">
          <span class="app-spinner" aria-hidden="true" />
          {copy.essayReviewing}
        </p>
      )}
      {text !== null && (
        <div class="forgiving-helper" role="alert">
          <strong>{text.title}</strong> {text.body}{' '}
          <button type="button" class="text-action-btn" data-copy-pending="apps-state" onClick={load}>
            {copy.retry}
          </button>
        </div>
      )}

      {review !== null && (
        <div class="essay-body">
          {review.overall.length > 0 && (
            <section aria-labelledby="essayOverallTitle">
              <h3 class="section-label" id="essayOverallTitle" data-copy-pending="apps-state">
                {copy.essayOverall}
              </h3>
              <ul class="essay-overall">
                {review.overall.map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
              </ul>
            </section>
          )}
          <section aria-labelledby="essayCommentsTitle">
            <h3 class="section-label" id="essayCommentsTitle" data-copy-pending="apps-state">
              {copy.essayComments}
            </h3>
            {review.comments.length === 0 ? (
              <p class="essay-state" data-copy-pending="apps-state">
                {copy.essayNone}
              </p>
            ) : (
              <ol class="essay-comments">
                {review.comments.map((c, i) => (
                  <li key={i} class="essay-comment">
                    <blockquote class="essay-quote">{c.quote}</blockquote>
                    <div class="essay-note">
                      <span class="mono-tag-stone" data-copy-pending="apps-state">
                        {copy.essayCategory[c.category] ?? c.category}
                      </span>
                      <p>{c.comment}</p>
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </section>
        </div>
      )}
    </Modal>
  );
}
