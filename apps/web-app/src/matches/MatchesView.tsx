import type { FitTier, MatchFlag } from '@prometheus/contracts';
import { failureView } from '@prometheus/api-client';
import type { FailureLike } from '@prometheus/ui-tokens/problem';
import { useQuery, useQueryClient } from '@tanstack/preact-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useState } from 'preact/hooks';
import { m } from '../i18n';
import { INTAKE_COPY } from '../intake/copy';
import { askAbout } from '../counselor/thread';
import { locale } from '../locale';
import { NO_ACTIVE } from '../portal/link';
import { failureText } from '../regulated';
import { showToast } from '../toast';
import { profileQuery } from '../data';
import {
  MATCHES_KEY,
  hasMatches,
  listMatches,
  quoteCart,
  setShortlisted,
  type CartQuote,
  type MatchList,
  type MatchRow,
} from './api';
import { purchaseRefusal } from '../checkout/CheckoutView';
import { CHECKOUT_COPY } from '../checkout/copy';
import { StoryModal } from '../checkout/StoryModal';
import { MATCHES_COPY } from './copy';
import { eur, initials, longDate, wholeEur } from './format';
import { sessionEpoch, stillCurrent } from '../forget';
import { campaignWords, quoteOffer } from '../checkout/offer';

/**
 * Stage 2 (route `/`, T7 M-B3): PORT of vault mockup/dashboard.html `#viewMatches` + dashboard.js `renderProfileStrip`, `buildMatchCard`,
 * `renderMatches`, `toggleShortlist`, `renderCartBar` @ 48798e0, in the mockup's markup and classes (mockup/dashboard.css), on the real
 * `GET /matches`, `POST /matches/:id/shortlist` and `POST /cart/quote`.
 *
 * Allowed changes (hand-back list): real data only (the season pill is the matches' own admission season; the country pills are the
 * countries the server matched; the meta row is degree · tuition · deadline; the logo box carries the university's initials: no logo field
 * exists); the shortlist flag is the server's (the button waits for its answer, the toast's Undo calls the route again); every cart figure
 * and the offer pill are fields of the server's quote (a refused cart shows the server's refusal, never a client price); the "why you
 * qualify" rows are the server's eligibility reason codes. Not drawn because no route carries the data (CONTRACT_GAPS, hand-back): the
 * profile chips and the 11/12-year attestat line, the S2b preference banner, the per-card official source / verification badge and the
 * citation facts, the per-card fees of a program that is not in the priced shortlist, the <72 h lock, the flag-a-discrepancy drawer and
 * the S2a whisper (docs/11 subjects), the story card (next part). "Ask AI" asks the counselor about the card (M-B5, the mockup's askCounselorAboutProgram).
 */

type Tier = 'ALL' | FitTier;
const TIER_CLASS: Readonly<Record<FitTier, string>> = {
  ELIGIBLE_NOW: 'tier-eligible',
  CONDITIONAL: 'tier-conditional',
  REACH: 'tier-reach',
};
const SCHOLARSHIP = 'SCHOLARSHIP_DEPENDENT';

function tierLabel(tier: FitTier): string {
  const mock = m.value;
  return tier === 'ELIGIBLE_NOW'
    ? mock['matches.tierLabels.ELIGIBLE']
    : tier === 'CONDITIONAL'
      ? mock['matches.tierLabels.CONDITIONAL']
      : mock['matches.tierLabels.REACH'];
}

/** R4c N-R: "meets every rule" is said of an ELIGIBLE_NOW card only; a REACH / CONDITIONAL card without flags says nothing. */
export function RuleRows(props: { readonly flags: readonly MatchFlag[]; readonly tier: FitTier }) {
  const copy = MATCHES_COPY[locale.value];
  if (props.flags.length === 0)
    return props.tier !== 'ELIGIBLE_NOW' ? null : (
      <div class="rule-row">
        <span class="rule-ico rule-pass">✓</span>
        <span data-copy-pending="matches-reason">{copy.noFlags}</span>
      </div>
    );
  return (
    <>
      {props.flags.map((flag) => {
        const warn = flag.effect !== 'INFO';
        return (
          <div class="rule-row" key={flag.code}>
            <span class={`rule-ico ${warn ? 'rule-warn' : 'rule-info'}`}>{warn ? '!' : 'i'}</span>
            <span data-copy-pending="matches-reason">{copy.reasons[flag.code]}</span>
          </div>
        );
      })}
    </>
  );
}

function MatchCard(props: {
  readonly row: MatchRow;
  readonly quote: CartQuote | undefined;
  readonly busy: boolean;
  readonly onToggle: (row: MatchRow) => void;
  /** the mockup opens its first two cards' rules on load (`state.expandedCards`) */
  readonly initiallyExpanded: boolean;
}) {
  const mock = m.value;
  const shown = locale.value;
  const row = props.row;
  const [expanded, setExpanded] = useState(props.initiallyExpanded);
  const line = props.quote?.lines.find((l) => l.program_id === row.program_id);
  const flags = [...row.reasons, ...row.action_flags];
  const rulesId = `rules-${row.match_id}`;
  return (
    <article
      class={`match-card${row.is_shortlisted ? ' is-shortlisted' : ''}`}
      data-program-id={row.program_id}
      data-tier={row.fit_tier}
    >
      <div class="match-card-head">
        <div class="match-card-identity">
          <div class="uni-logo-box" aria-hidden="true">
            {initials(row.university_name_en)}
          </div>
          <div class="match-titles">
            <h3 class="match-program-title">{row.program_name_en}</h3>
            <p class="match-uni-sub">
              {row.city_name_en === null
                ? row.university_name_en
                : `${row.university_name_en} · ${row.city_name_en}`}
            </p>
            <div class="match-meta-row">
              {`${row.degree_level} · ${wholeEur(row.tuition_annual_eur)}${INTAKE_COPY[shown].perYear} · ${longDate(shown, row.app_window_close_at)}`}
            </div>
          </div>
        </div>
        <div class="match-head-right">
          <span class={`tier-pill ${TIER_CLASS[row.fit_tier]}`}>{tierLabel(row.fit_tier)}</span>
        </div>
      </div>

      <div class="dual-fee-strip">
        <div class="fee-col">
          <span class="fee-col-label">{`${mock['matches.feePrometheus']} (${row.pricing_tier_code})`}</span>
          <div class="fee-col-val">
            <span>{line === undefined ? '—' : eur(line.unit_price_eur_cents)}</span>
            <span class="fee-col-sub">{mock['matches.zeroCommission']}</span>
          </div>
        </div>
        <div class="fee-col fee-col-right">
          <span class="fee-col-label">{mock['matches.feeOfficial']}</span>
          <div class="fee-col-val">
            <span>
              {line?.official_portal_fee_eur_cents == null ? '—' : eur(line.official_portal_fee_eur_cents)}
            </span>
            <span class="fee-zero-now">{mock['matches.paidLaterZeroNow']}</span>
          </div>
        </div>
      </div>

      <div class="qualify-toggle-row">
        <button
          type="button"
          class="qualify-toggle-btn"
          aria-expanded={expanded}
          aria-controls={rulesId}
          onClick={() => setExpanded(!expanded)}
        >
          {(expanded ? '▾ ' : '▸ ') + (expanded ? mock['matches.hideQualify'] : mock['matches.whyQualify'])}
        </button>
      </div>
      {expanded && (
        <div class="qualify-rules-panel" id={rulesId}>
          <RuleRows flags={flags} tier={row.fit_tier} />
        </div>
      )}

      <div class="match-card-footer">
        <button
          type="button"
          class="ask-ai-link-btn"
          aria-controls="counselorRail"
          onClick={() => askAbout(locale.value, row.university_name_en, row.program_name_en)}
        >
          {mock['matches.askAi']}
        </button>
        {/* ENG-T7 M-Q: a paid programme is not offered again (the server refuses its star: PROGRAM_ALREADY_PURCHASED) */}
        {row.purchase_state === 'PURCHASED' ? (
          <span class="mono-tag-emerald" data-copy-pending="checkout-state" data-purchase="PURCHASED">
            {CHECKOUT_COPY[locale.value].purchasedTag}
          </span>
        ) : (
          <button
            type="button"
            class={`shortlist-btn${row.is_shortlisted ? ' is-in' : ''}`}
            aria-pressed={row.is_shortlisted}
            aria-busy={props.busy ? true : undefined}
            disabled={props.busy}
            onClick={() => props.onToggle(row)}
          >
            {row.is_shortlisted ? (
              <>
                <span class="shortlist-check" aria-hidden="true">
                  ✓
                </span>
                <span>{mock['matches.inShortlist']}</span>
              </>
            ) : (
              mock['matches.addShortlist']
            )}
          </button>
        )}
        {row.purchase_state === 'IN_OPEN_ORDER' && (
          <span class="mono-tag-amber" data-copy-pending="checkout-state" data-purchase="IN_OPEN_ORDER">
            {CHECKOUT_COPY[locale.value].openOrderTag}
          </span>
        )}
      </div>
    </article>
  );
}

function CartBar(props: {
  readonly count: number;
  readonly quote: CartQuote | undefined;
  readonly pending: boolean;
  readonly refusal: FailureLike | null;
}) {
  const mock = m.value;
  const shown = locale.value;
  const copy = MATCHES_COPY[shown];
  const navigate = useNavigate();
  const q = props.quote;
  const refused = props.refusal === null ? null : failureText(props.refusal);
  // ADR-S-T7-23b: the offer the server applied (its campaign, a bundle, or none), old and new servers alike
  const offer = q === undefined ? null : quoteOffer(q);
  const campaign = offer?.kind === 'campaign' ? campaignWords(offer, copy.foundingBeta) : null;
  const pill =
    offer === null
      ? null
      : offer.kind === 'campaign'
        ? (campaign?.text ?? null)
        : offer.kind === 'bundle'
          ? offer.pct === 15
            ? mock['cart.bundle15']
            : mock['cart.bundle10']
          : mock['cart.standard'];
  return (
    <div class="cart-bar-wrap" id="cartBarWrap">
      <div class="cart-bar-obsidian" role="region" aria-label={copy.aria.cart}>
        <div class="cart-bar-info">
          <div class="cart-bar-top">
            <span class="cart-bar-count">{copy.programs(q?.lines.length ?? props.count)}</span>
            {pill !== null && (
              <span
                class="cart-bar-bundle"
                {...(campaign === null ? {} : { 'data-copy-pending': campaign.pending })}
              >
                {pill}
              </span>
            )}
          </div>
          <div class="cart-bar-price" aria-live="polite">
            {q !== undefined ? (
              <>
                <span class="cart-bar-eur mono-num">{eur(q.gross_eur_cents)}</span>
                <span class="cart-bar-azn mono-num">{`≈ ${q.approx_azn} AZN`}</span>
              </>
            ) : (
              <span class="cart-bar-azn">{props.pending ? copy.pricing : (refused?.body ?? '')}</span>
            )}
          </div>
        </div>
        <button
          type="button"
          class="btn-ember-cart"
          data-cta="primary"
          disabled={q === undefined}
          onClick={() => void navigate({ to: '/checkout' })}
        >
          <span>{mock['cart.continue']}</span>
          <span aria-hidden="true">→</span>
        </button>
      </div>
    </div>
  );
}

export function MatchesView() {
  const mock = m.value;
  const shown = locale.value;
  const copy = MATCHES_COPY[shown];
  const queryClient = useQueryClient();
  const [country, setCountry] = useState<string>('ALL');
  const [tier, setTier] = useState<Tier>('ALL');
  const [scholarshipOnly, setScholarshipOnly] = useState(false);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [story, setStory] = useState(false);

  const profile = useQuery(profileQuery());
  const intakeDone = hasMatches(profile.data?.status);
  const matches = useQuery({
    queryKey: MATCHES_KEY,
    queryFn: listMatches,
    retry: false,
    enabled: intakeDone,
  });
  const rows = matches.data?.matches ?? [];
  const shortlisted = rows.filter((r) => r.is_shortlisted);
  const cartKey = shortlisted.map((r) => r.program_id).sort();
  const quote = useQuery({
    queryKey: ['cart-quote', ...cartKey],
    queryFn: () => quoteCart(shortlisted),
    enabled: shortlisted.length > 0,
    retry: false,
    // a shortlist set is re-quoted whenever it comes back (the server's prices and quote expiry are its own); never re-shown from cache
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const refusal = quote.error === null ? null : failureView(quote.error);

  async function toggle(row: MatchRow, undoable = true): Promise<void> {
    if (busy.has(row.match_id)) return;
    const epoch = sessionEpoch();
    setBusy((s) => new Set(s).add(row.match_id));
    try {
      const answer = await setShortlisted(row.match_id, !row.is_shortlisted);
      // M-B5 H-7: the answer of a session that has ended is dropped (no cache write, no toast naming its choice)
      if (!stillCurrent(epoch)) return;
      // the server's stored state, never the click's
      queryClient.setQueryData<MatchList>(MATCHES_KEY, (list) =>
        list === undefined
          ? list
          : {
              ...list,
              matches: list.matches.map((r) =>
                r.match_id === answer.match_id ? { ...r, is_shortlisted: answer.is_shortlisted } : r,
              ),
            },
      );
      const after = { ...row, is_shortlisted: answer.is_shortlisted };
      const message = answer.is_shortlisted
        ? copy.added(row.university_name_en)
        : copy.removed(row.university_name_en);
      showToast(message, undoable && !answer.is_shortlisted ? () => void toggle(after, false) : undefined);
    } catch (failure) {
      if (!stillCurrent(epoch)) return;
      const purchase = purchaseRefusal(failure, locale.value);
      const text = failureText(failureView(failure));
      if (purchase !== null) showToast(purchase);
      else if (text !== null) showToast(text.body);
      void queryClient.invalidateQueries({ queryKey: MATCHES_KEY });
    } finally {
      setBusy((s) => {
        const next = new Set(s);
        next.delete(row.match_id);
        return next;
      });
    }
  }

  const countries = [...new Set(rows.map((r) => r.country_iso2))].sort();
  const seasons = [...new Set(rows.map((r) => r.admission_season))];
  const visible = rows.filter(
    (r) =>
      (country === 'ALL' || r.country_iso2 === country) &&
      (tier === 'ALL' || r.fit_tier === tier) &&
      (!scholarshipOnly || [...r.reasons, ...r.action_flags].some((f) => f.code === SCHOLARSHIP)),
  );
  const notFound =
    // a cached profile from before the intake is re-read on mount: only a fresh answer says "no intake yet"
    (profile.isSuccess && !profile.isFetching && !intakeDone) ||
    (matches.error !== null && failureView(matches.error).code === 'NOT_FOUND');
  const tiers: readonly [Tier, string][] = [
    ['ALL', mock['matches.tierAll']],
    ['ELIGIBLE_NOW', mock['matches.tierEligible']],
    ['CONDITIONAL', mock['matches.tierConditional']],
    ['REACH', mock['matches.tierReach']],
  ];

  return (
    <section class="view-pane" id="viewMatches" aria-labelledby="viewMatchesTitle">
      <header class="view-header">
        <div class="view-header-top">
          <div>
            <p class="view-kicker">{mock['matches.kicker']}</p>
            <h1 class="view-title" id="viewMatchesTitle">
              {mock['matches.title']}
            </h1>
          </div>
          {rows.length > 0 && (
            <div class="view-header-actions">
              <button
                type="button"
                class="btn-outline-sm"
                id="openStoryModalBtn"
                aria-haspopup="dialog"
                onClick={() => setStory(true)}
              >
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.6"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <rect x="4" y="1.8" width="8" height="12.4" rx="1.6" />
                  <path d="M6.8 11.8h2.4" />
                </svg>
                <span>{mock['matches.storyBtn']}</span>
              </button>
            </div>
          )}
        </div>
      </header>
      {story && <StoryModal rows={rows} onClose={() => setStory(false)} />}

      {matches.isPending && !notFound && (
        <div class="empty-surface" role="status" data-copy-pending="matches-state">
          <p>{copy.loading}</p>
        </div>
      )}

      {(notFound || (matches.isSuccess && rows.length === 0)) && (
        <div class="empty-surface" data-copy-pending="matches-state">
          <h2>{copy.noMatchesTitle}</h2>
          <p>{copy.noMatchesBody}</p>
          <Link to="/intake" className="btn-charcoal-md" activeProps={NO_ACTIVE}>
            {INTAKE_COPY[shown].startIntake}
          </Link>
        </div>
      )}

      {matches.isError && !notFound && (
        <div class="empty-surface" role="alert" data-copy-pending="matches-state">
          <h2>{copy.failed}</h2>
          <button type="button" class="btn-charcoal-md" onClick={() => void matches.refetch()}>
            {copy.retry}
          </button>
        </div>
      )}

      {rows.length > 0 && (
        <>
          <div class="profile-strip" id="profileStrip">
            <div class="profile-strip-left">
              {seasons.map((season) => (
                <span class="mono-season-pill" key={season}>
                  {season}
                </span>
              ))}
              <div class="profile-chips" id="profileSummaryChips" />
            </div>
            <Link to="/profile" className="text-action-btn" activeProps={NO_ACTIVE}>
              {mock['matches.editProfile']}
            </Link>
          </div>

          <div class="filter-bar" id="matchesFilterBar">
            <div class="filter-group" role="group" aria-label={copy.aria.countries}>
              {['ALL', ...countries].map((code) => (
                <button
                  type="button"
                  key={code}
                  class={`filter-pill${country === code ? ' is-active' : ''}`}
                  aria-pressed={country === code}
                  onClick={() => setCountry(code)}
                >
                  {code === 'ALL' ? copy.allCountries : code}
                </button>
              ))}
            </div>
            <div class="filter-group-right">
              <div class="filter-group" role="group" aria-label={copy.aria.tiers}>
                {tiers.map(([value, label]) => (
                  <button
                    type="button"
                    key={value}
                    class={`filter-pill${tier === value ? ' is-active' : ''}`}
                    aria-pressed={tier === value}
                    onClick={() => setTier(value)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                class={`filter-pill filter-pill-scholarship${scholarshipOnly ? ' is-active' : ''}`}
                aria-pressed={scholarshipOnly}
                onClick={() => setScholarshipOnly(!scholarshipOnly)}
              >
                {mock['matches.scholarships']}
              </button>
            </div>
          </div>

          <div class="matches-stream" id="matchesStream">
            {visible.length === 0 ? (
              <div class="empty-surface">{mock['matches.noFilterResults']}</div>
            ) : (
              visible.map((row, i) => (
                <MatchCard
                  initiallyExpanded={i < 2}
                  key={row.match_id}
                  row={row}
                  quote={quote.data}
                  busy={busy.has(row.match_id)}
                  onToggle={(r) => void toggle(r)}
                />
              ))
            )}
          </div>

          {shortlisted.length > 0 && (
            <CartBar
              count={shortlisted.length}
              quote={quote.data}
              pending={quote.isFetching && quote.data === undefined}
              refusal={refusal}
            />
          )}
        </>
      )}
    </section>
  );
}
