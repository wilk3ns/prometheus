import { Link } from '@tanstack/react-router';
import type { ComponentChildren } from 'preact';
import { m, t } from '../i18n';
import { INTAKE_COPY } from '../intake/copy';
import { locale } from '../locale';
import { NO_ACTIVE } from './link';

/**
 * The portal's view panes (vault mockup/dashboard.html `.view-pane` + `.view-header`), each with its mockup kicker, title and sub-line.
 * The data-driven bodies arrive with their parts (Matches, Shortlist & Pay: M-B3; Applications: M-B4; Refer & Earn, Profile: M-B5).
 * Until then each pane shows a designed empty state from the real absence of data: the mockup's own where it draws one (the empty
 * shortlist, the pre-checkout Applications card), otherwise the studio's interim card in the mockup's `.empty-surface` language.
 */
function Pane(props: {
  readonly id: string;
  readonly kicker: string;
  readonly title: string;
  readonly sub?: string;
  readonly children: ComponentChildren;
}) {
  return (
    <section class="view-pane" id={props.id} aria-labelledby={`${props.id}Title`}>
      <header class="view-header">
        <p class="view-kicker">{props.kicker}</p>
        <h1 class="view-title" id={`${props.id}Title`}>
          {props.title}
        </h1>
        {props.sub !== undefined && <p class="view-sub">{props.sub}</p>}
      </header>
      {props.children}
    </section>
  );
}

function Interim(props: { readonly intake?: boolean }) {
  const copy = t.value.shell;
  return (
    <div class="empty-surface" data-interim="">
      <h2>{copy.interimTitle}</h2>
      <p>{copy.interimBody}</p>
      {props.intake === true && (
        <Link to="/intake" className="btn-charcoal-md" activeProps={NO_ACTIVE}>
          {INTAKE_COPY[locale.value].startIntake}
        </Link>
      )}
    </div>
  );
}

export function MatchesView() {
  const mock = m.value;
  return (
    <Pane id="viewMatches" kicker={mock['matches.kicker']} title={mock['matches.title']}>
      <Interim intake />
    </Pane>
  );
}

export function CheckoutView() {
  const mock = m.value;
  return (
    <Pane
      id="viewCheckout"
      kicker={mock['checkout.kicker']}
      title={mock['checkout.title']}
      sub={mock['checkout.sub']}
    >
      <div class="empty-surface">
        <h2>{mock['checkout.emptyTitle']}</h2>
        <p>{mock['checkout.emptyDesc']}</p>
        <Link to="/" className="btn-charcoal-md" activeProps={NO_ACTIVE}>
          {mock['checkout.backToMatches']}
        </Link>
      </div>
    </Pane>
  );
}

export function ApplicationsView() {
  const mock = m.value;
  return (
    <Pane id="viewApplications" kicker={mock['apps.kicker']} title={mock['apps.title']}>
      <div class="surface-card apps-locked-card">
        <h2 class="section-heading">{mock['apps.prePayTitle']}</h2>
        <p class="view-sub">{mock['apps.prePayDesc']}</p>
        <div class="apps-locked-actions">
          <Link to="/checkout" className="btn-charcoal-md" activeProps={NO_ACTIVE}>
            {mock['apps.goCheckout']}
          </Link>
        </div>
      </div>
    </Pane>
  );
}

export function ReferView() {
  const mock = m.value;
  return (
    <Pane id="viewRefer" kicker={mock['refer.kicker']} title={mock['refer.title']} sub={mock['refer.sub']}>
      <Interim />
    </Pane>
  );
}

export function ProfileView() {
  const mock = m.value;
  return (
    <Pane
      id="viewProfile"
      kicker={mock['profile.kicker']}
      title={mock['profile.title']}
      sub={mock['profile.sub']}
    >
      <Interim />
    </Pane>
  );
}
