import { apiPath } from '@prometheus/api-client';
import { useQuery } from '@tanstack/preact-query';
import { useState } from 'preact/hooks';
import { siteOrigin } from '../config';
import { m } from '../i18n';
import { locale } from '../locale';
import { eur, longDate } from '../matches/format';
import { session } from '../session/app-session';
import { STUDIO_COPY } from './studio-copy';
import './mb5.css';

/**
 * `GET /account/referrals` (T7 M-0.2b) and `GET /credits` (ENG-T4 4): no contracts response schema (CONTRACT_GAP): the types mirror
 * `referralLedgerView` and `CheckoutService.credits` at the branch head. No referee is ever named by the server.
 */
export interface ReferralReward {
  readonly id: string;
  readonly amount_eur_cents: number;
  readonly status: string;
  readonly season_code: string;
  readonly earned_at: string;
  readonly vests_at: string;
  readonly expires_at: string;
}
export interface ReferralLedgerView {
  readonly code: string | null;
  readonly season_cap_eur_cents: number;
  readonly rewards: readonly ReferralReward[];
}
export interface CreditsView {
  readonly available: { readonly swap_credit_eur_cents: number; readonly promo_credit_eur_cents: number };
}

const owner = (): string => session.account.value?.applicantId ?? 'anonymous';

/**
 * The rewards still inside their 72 h vest, as one figure for the mockup's "Pending" tile. [DERIVED] a display total of the server's own
 * amounts (the ledger names each one below); CONTRACT_GAP: the ledger should answer the total itself (`pending_eur_cents`).
 */
export function pendingCents(rewards: readonly ReferralReward[]): number {
  return rewards.filter((r) => r.status === 'PENDING_VEST').reduce((sum, r) => sum + r.amount_eur_cents, 0);
}

/**
 * Refer & Earn: PORT of vault mockup/dashboard.html `#viewRefer` (view header; `.ledger-stats-grid` with three `.surface-card.stat-tile`;
 * `.surface-card.refer-share-card` with the `.section-label`, `.parent-url-box` (code + copy), `.parent-share-row`, `.refer-rule-note`).
 * Over the mockup:
 *  - real data: Available = `GET /credits` available promo credit, Pending = the vesting rewards of the ledger, Season cap = the ledger's
 *    `season_cap_eur_cents`; the box shows the student's own `PRM-` code (the ledger has no invite URL: CONTRACT_GAP), copy = the code;
 *  - TELEGRAM-ONLY: the mockup's "Share on WhatsApp" slot is "Share on Telegram" (t.me/share) plus the device's share sheet (Web Share);
 *  - STUDIO (no mockup): the 72 h vesting ledger list in the mockup's card language and its empty state; the "no code yet" state.
 */
export function ReferView() {
  const mock = m.value;
  const shown = locale.value;
  const copy = STUDIO_COPY[shown];
  const [copied, setCopied] = useState(false);
  const ledger = useQuery({
    queryKey: [owner(), 'referrals'],
    queryFn: ({ signal }) =>
      session.api.get<ReferralLedgerView>(apiPath`/api/v1/account/referrals`, { signal }),
    retry: false,
  });
  const credits = useQuery({
    queryKey: [owner(), 'credits'],
    queryFn: ({ signal }) => session.api.get<CreditsView>(apiPath`/api/v1/credits`, { signal }),
    retry: false,
  });
  const data = ledger.data;
  const code = data?.code ?? null;
  const shareText = code === null ? '' : copy.refer.shareText(code);
  const landing = `${siteOrigin()}/${shown}/`;
  const figure = (cents: number | undefined): string => (cents === undefined ? '—' : eur(cents));

  return (
    <section class="view-pane" id="viewRefer" aria-labelledby="viewReferTitle">
      <header class="view-header">
        <p class="view-kicker">{mock['refer.kicker']}</p>
        <h1 class="view-title" id="viewReferTitle">
          {mock['refer.title']}
        </h1>
        <p class="view-sub">{mock['refer.sub']}</p>
      </header>

      {(ledger.isError || credits.isError) && (
        <div class="empty-surface" role="alert" data-copy-pending="mb5-state">
          <h2>{copy.failed}</h2>
          <button
            type="button"
            class="btn-charcoal-md"
            onClick={() => {
              void ledger.refetch();
              void credits.refetch();
            }}
          >
            {copy.retry}
          </button>
        </div>
      )}

      <div class="ledger-stats-grid" aria-busy={ledger.isPending || credits.isPending ? true : undefined}>
        <div class="surface-card stat-tile">
          <span class="stat-label">{mock['refer.available']}</span>
          <span class="stat-value mono-num" id="referAvailable">
            {figure(credits.data?.available.promo_credit_eur_cents)}
          </span>
        </div>
        <div class="surface-card stat-tile">
          <span class="stat-label">{mock['refer.pending']}</span>
          <span class="stat-value mono-num" id="referPending">
            {figure(data === undefined ? undefined : pendingCents(data.rewards))}
          </span>
        </div>
        <div class="surface-card stat-tile">
          <span class="stat-label">{mock['refer.seasonCap']}</span>
          <span class="stat-value mono-num" id="referSeasonCap" data-copy-pending="mb5-state">
            {data === undefined ? '—' : copy.refer.seasonCap(eur(data.season_cap_eur_cents))}
          </span>
        </div>
      </div>

      <div class="surface-card refer-share-card">
        <h2 class="section-label">{mock['refer.yourLink']}</h2>
        {code === null ? (
          <p class="refer-rule-note" data-copy-pending="mb5-state" id="referNoCode">
            {ledger.isPending ? copy.loading : copy.refer.noCode}
          </p>
        ) : (
          <>
            <div class="parent-url-box">
              <code class="parent-url-code" id="referUrlCode" aria-label={copy.refer.codeLabel}>
                {code}
              </code>
              <button
                type="button"
                class="btn-charcoal-sm"
                id="referCopyBtn"
                data-copy-pending="mb5-state"
                onClick={() => {
                  // "Copied" only when the clipboard took it (R4c N-O)
                  navigator.clipboard?.writeText(code).then(
                    () => {
                      setCopied(true);
                      setTimeout(() => setCopied(false), 2000);
                    },
                    () => undefined,
                  );
                }}
              >
                {copied ? copy.refer.copied : copy.refer.copyCode}
              </button>
            </div>
            <div class="parent-share-row">
              {typeof navigator.share === 'function' && (
                <button
                  type="button"
                  class="btn-outline-sm"
                  id="referShareNative"
                  data-copy-pending="telegram-only"
                  onClick={() =>
                    void navigator.share({ text: shareText, url: landing }).catch(() => undefined)
                  }
                >
                  {copy.refer.shareNative}
                </button>
              )}
              <a
                href={`https://t.me/share/url?url=${encodeURIComponent(landing)}&text=${encodeURIComponent(shareText)}`}
                class="btn-outline-sm"
                id="referTelegramBtn"
                target="_blank"
                rel="noopener noreferrer"
                data-copy-pending="telegram-only"
              >
                {copy.refer.shareTelegram}
              </a>
            </div>
          </>
        )}
        <p class="refer-rule-note">{mock['refer.antiAbuse']}</p>
      </div>

      {/* STUDIO: the 72 h vesting ledger (the mockup draws only the three totals) */}
      <div class="surface-card refer-ledger-card" id="referLedger">
        <h2 class="section-label" data-copy-pending="mb5-state">
          {copy.refer.ledgerTitle}
        </h2>
        {data !== undefined && data.rewards.length === 0 && (
          <p class="refer-rule-note" data-copy-pending="mb5-state">
            {copy.refer.ledgerEmpty}
          </p>
        )}
        {data !== undefined && data.rewards.length > 0 && (
          <ul class="refer-ledger-list">
            {data.rewards.map((r) => (
              <li key={r.id} class="refer-ledger-row">
                <span class="mono-num refer-ledger-amount">{eur(r.amount_eur_cents)}</span>
                <span class="refer-ledger-when" data-copy-pending="mb5-state">
                  {r.status === 'PENDING_VEST'
                    ? copy.refer.vests(longDate(shown, r.vests_at))
                    : copy.refer.earned(longDate(shown, r.earned_at))}
                </span>
                <span
                  class={r.status === 'AVAILABLE' ? 'mono-tag-emerald' : 'mono-tag-stone'}
                  data-copy-pending="mb5-state"
                >
                  {copy.refer.status[r.status] ?? r.status}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
