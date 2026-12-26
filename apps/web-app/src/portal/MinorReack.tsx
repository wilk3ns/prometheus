import { apiPath, failureView } from '@prometheus/api-client';
import type { MeView, MinorNoticeAckResponse } from '@prometheus/contracts';
import { useQuery, useQueryClient } from '@tanstack/preact-query';
import { useEffect, useRef, useState } from 'preact/hooks';
import { completionQuery, meQuery } from '../data';
import { sessionEpoch, stillCurrent } from '../forget';
import { MINOR_NOTICE, minorNoticeHash } from '../gate/binding';
import { t } from '../i18n';
import { locale } from '../locale';
import { failureText, regulated } from '../regulated';
import { session } from '../session/app-session';

type Text = { readonly title: string; readonly body: string } | null;

/**
 * ENG-T8 M-10: a correction by the back office made this student a minor, so the notice of the Profile Gate is owed before any quote or
 * order. The portal shows this instead of its views (Settings stays reachable: language, data rights, sign-out). The notice is COPY-U1
 * verbatim and the acknowledgement binds the hash of exactly the text shown, proved here against the server's own for that language.
 */
export function MinorReack() {
  const queryClient = useQueryClient();
  const shown = locale.value;
  const copy = t.value.gate;
  const form = useQuery(completionQuery(shown));
  const heading = useRef<HTMLHeadingElement>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Text>(null);

  useEffect(() => heading.current?.focus(), []);
  // a refusal belongs to the text it was about
  useEffect(() => setProblem(null), [shown]);

  const drift: Text = { title: copy.consentTitle, body: copy.hashDrift };

  async function acknowledge(): Promise<void> {
    if (busy || form.data === undefined) return;
    const epoch = sessionEpoch();
    setBusy(true);
    setProblem(null);
    try {
      const hash = await minorNoticeHash(form.data, shown);
      // the language changed while the text was proved: another text is on screen now, so nothing is acknowledged
      if (!stillCurrent(epoch) || locale.peek() !== shown) return;
      if (hash === null) {
        setProblem(drift);
        return;
      }
      const answer = await session.api.post<MinorNoticeAckResponse>(apiPath`/api/v1/me/minor-notice/ack`, {
        locale: shown,
        copy_sha256: hash,
      });
      if (!stillCurrent(epoch)) return;
      queryClient.setQueryData<MeView>(meQuery().queryKey, (me) =>
        me === undefined ? me : { ...me, minor_reack_required: answer.minor_reack_required },
      );
      // the quotes and orders refused until now are asked again
      void queryClient.invalidateQueries();
    } catch (failure) {
      if (!stillCurrent(epoch)) return;
      const view = failureView(failure);
      setProblem(view.code === 'CONSENT_INVALID' ? drift : failureText(view));
    } finally {
      setBusy(false);
    }
  }

  const shownProblem = problem ?? (form.isError ? failureText(failureView(form.error)) : null);
  return (
    <section class="view-pane" id="viewMinorReack" aria-labelledby="minorReackTitle">
      <header class="view-header">
        <h1 class="view-title" id="minorReackTitle" tabIndex={-1} ref={heading}>
          {copy.consentTitle}
        </h1>
      </header>
      <div class="surface-card minor-reack">
        <p>{regulated(MINOR_NOTICE)}</p>
        {shownProblem !== null && (
          <div class="forgiving-helper" role="alert">
            <strong>{shownProblem.title}</strong> {shownProblem.body}
          </div>
        )}
        <button
          type="button"
          class="btn-charcoal-md"
          disabled={busy || form.isPending}
          aria-busy={busy}
          onClick={() => void (form.isError ? form.refetch() : acknowledge())}
        >
          {copy.next}
        </button>
      </div>
    </section>
  );
}
