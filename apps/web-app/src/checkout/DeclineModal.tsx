import { SUPPORT_EMAIL } from '../config';
import { m } from '../i18n';
import { locale } from '../locale';
import { Modal } from '../portal/Modal';
import { regulated } from '../regulated';
import { CHECKOUT_COPY } from './copy';

/**
 * PORT of the mockup's AZ bank soft-decline drawer (vault mockup/dashboard.html `#azDeclineModal`: `.modal-decline`, the amber head with
 * its mono tag and title, `.decline-body` with the intro, the checks list and the three actions). It opens only for the six ux/01 Block 6
 * tokens (`declined` outcome of the shared PaymentUiPort, ADR-S-T7-21). TEXT: the title and the tips are COPY-U1 verbatim
 * (`parent.pay.decline_title`, `parent.pay.decline_tips`, one string: the mockup's two titled checks have no COPY-U1 keys — the same
 * slot reading as on pay., UPSTREAM); the intro and the two retry buttons are the mockup's own. TELEGRAM-ONLY: the mockup's
 * `decline.whatsapp` link (wa.me sample number) is removed; no student Telegram handle is configured in the app, so the slot is the support
 * e-mail, as on pay. (flagged).
 */
export function DeclineModal(props: {
  readonly onClose: () => void;
  readonly onRetry: () => void;
  readonly onOtherCard: () => void;
}) {
  const mock = m.value;
  const copy = CHECKOUT_COPY[locale.value];
  return (
    <Modal id="azDeclineModal" labelledBy="azDeclineTitle" panelClass="modal-decline" onClose={props.onClose}>
      <div class="decline-amber-head">
        <div>
          <span class="mono-tag-amber" data-copy-pending="checkout-static">
            {copy.declineTag}
          </span>
          <h2 class="modal-title" id="azDeclineTitle">
            {regulated('parent.pay.decline_title')}
          </h2>
        </div>
        <button
          type="button"
          class="icon-btn-light modal-close-x"
          aria-label={copy.close}
          onClick={props.onClose}
        >
          ✕
        </button>
      </div>
      <div class="decline-body">
        <p class="decline-intro">{mock['decline.intro']}</p>
        <ul class="decline-checks">
          <li>
            <span>{regulated('parent.pay.decline_tips')}</span>
          </li>
        </ul>
        <div class="decline-actions">
          <button type="button" class="btn-charcoal-md" id="declineRetryExpressBtn" onClick={props.onRetry}>
            {mock['decline.retryExpress']}
          </button>
          <button
            type="button"
            class="btn-outline-md"
            id="declineUseOtherCardBtn"
            onClick={props.onOtherCard}
          >
            {mock['decline.otherCard']}
          </button>
          <a
            href={`mailto:${SUPPORT_EMAIL}`}
            class="btn-ghost-md"
            id="declineSupportLink"
            data-copy-pending="telegram-only"
            aria-label={`${copy.support}: ${SUPPORT_EMAIL}`}
          >
            {SUPPORT_EMAIL}
          </a>
        </div>
      </div>
    </Modal>
  );
}
