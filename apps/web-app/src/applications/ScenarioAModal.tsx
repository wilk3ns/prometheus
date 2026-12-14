import { m } from '../i18n';
import { locale } from '../locale';
import { Modal } from '../portal/Modal';
import { STUDIO_COPY } from '../portal/studio-copy';
import '../portal/mb5.css';

/**
 * "Preview Scenario A Policy": PORT of vault mockup/dashboard.html `#scenarioAModal` (`.modal-panel.modal-scenario-a`: the cobalt mono tag
 * and title head with the close ×, `.scenario-a-sub`, `.scenario-a-grid` of two `.scenario-card`s with their mono tags, titles, text and
 * buttons, the `.scenario-a-status` line) in the shared Modal (inert app, focus trap, Escape, focus return). Over the mockup:
 *  - it is a policy PREVIEW: the mockup's buttons confirmed a simulated choice ("preview confirmed"), which would be a fake state. Here they
 *    are drawn disabled and the status line (STUDIO, data-copy-pending) says where the real choice happens: on the card of a program whose
 *    deep verification found it ineligible, with the COPY-U1 `scenario_a.*` text and the server's amounts (`POST /orders/:id/items/:itemId/
 *    scenario-a-choice`). That entry needs the order item of an application (CONTRACT_GAP: `GET /orders` list, builder M-Q);
 *  - the mono tags are the mockup's literal markup text.
 */
export function ScenarioAModal(props: {
  readonly onClose: () => void;
  readonly returnFocus: HTMLElement | null;
}) {
  const mock = m.value;
  const copy = STUDIO_COPY[locale.value];
  return (
    <Modal
      id="scenarioAModal"
      labelledBy="scenarioATitle"
      panelClass="modal-scenario-a"
      onClose={props.onClose}
      returnFocus={props.returnFocus}
    >
      <div class="modal-head">
        <div>
          <span class="mono-tag-cobalt">SCENARIO A PROTECTION · ZERO DARK PATTERNS</span>
          <h2 class="modal-title" id="scenarioATitle">
            {mock['scenarioA.title']}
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
      <p class="scenario-a-sub">{mock['scenarioA.sub']}</p>
      <div class="scenario-a-grid">
        <div class="scenario-card">
          <span class="mono-tag-emerald">OPTION 1 · INSTANT</span>
          <h3>{mock['scenarioA.opt1Title']}</h3>
          <p>{mock['scenarioA.opt1Desc']}</p>
          <button
            type="button"
            class="btn-charcoal-md"
            id="scenarioASwapBtn"
            disabled
            aria-describedby="scenarioAStatus"
          >
            {mock['scenarioA.opt1Cta']}
          </button>
        </div>
        <div class="scenario-card">
          <span class="mono-tag-stone">OPTION 2 · CASH TO CARD</span>
          <h3>{mock['scenarioA.opt2Title']}</h3>
          <p>{mock['scenarioA.opt2Desc']}</p>
          <button
            type="button"
            class="btn-outline-charcoal-md"
            id="scenarioARefundBtn"
            disabled
            aria-describedby="scenarioAStatus"
          >
            {mock['scenarioA.opt2Cta']}
          </button>
        </div>
      </div>
      <p class="scenario-a-status" id="scenarioAStatus" role="status" data-copy-pending="mb5-state">
        {copy.scenarioA.previewNote}
      </p>
    </Modal>
  );
}
