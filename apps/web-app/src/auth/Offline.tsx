import { t } from '../i18n';
import { PmCard } from './card';

/** R4a N-C: a boot that could not reach the server offers a retry in the sign-in card's frame, never the sign-in form. */
export function Offline(props: { readonly onRetry: () => void }) {
  const copy = t.value.signIn;
  return (
    <PmCard labelledBy="offlineTitle" close={false}>
      <div class="pm-heading-block" role="alert">
        <h1 class="modal-title pm-title" id="offlineTitle">
          {copy.offlineTitle}
        </h1>
        <p class="pm-subtitle">{copy.offlineBody}</p>
      </div>
      <button type="button" class="btn btn-dark btn-full pm-step3-cta" onClick={props.onRetry}>
        {copy.offlineRetry}
      </button>
    </PmCard>
  );
}
