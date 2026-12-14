import { apiPath } from '@prometheus/api-client';
import { useQuery, useQueryClient } from '@tanstack/preact-query';
import { useRef, useState } from 'preact/hooks';
import { api } from '../../api';
import { useMe } from '../../caps';
import { showToast } from '../../toast';
import { describedBy, Field, SignedText, StepUpModal, useDialogSubject, visibleText } from '../../ui/actions';
import { int, usd, utc } from '../../ui/format';
import styles from '../../ui/ops.module.css';
import { Bar } from '../../ui/overlays';
import { OpsProblem } from '../../ui/problem';
import { Loading, Note, NotMeasured, TableScroll } from '../../ui/states';
import {
  BREAKER_NAMES,
  breakerBoardQuery,
  breakerTone,
  canClear,
  canSetFlag,
  flagsQuery,
  scopeOf,
  staffReasonError,
  telemetryQuery,
  type BreakerBoardRow,
  type FlagRow,
  type TelemetryAnswer,
} from './data';

const STATUS_TONE: Readonly<Record<string, string>> = {
  GREEN: 'emerald',
  DEGRADED: 'amber',
  DOWN: 'crimson',
};

/**
 * Module 2 — AI Status, Telemetry, Unit Economics & Kill Switches (docs/08 Module 2), designed in the mockup's language: the subsystem grid
 * as a Swiss table of the server's 7-day calls / cost / outcomes (or the status word a STATUS_ONLY role reads), the daily cost as the
 * mockup's decomposition bars, the circuit-breaker board (clear: BREAKER_CLEAR step-up) and the feature flags (each flag's own step-up).
 * The per-subsystem instruments and the Unit Economics card docs/08 lists have no route yet: they keep their slab and say so.
 */
export function Telemetry() {
  const { caps } = useMe();
  const telemetry = useQuery(telemetryQuery);
  const breakers = useQuery(breakerBoardQuery);
  const flags = useQuery(flagsQuery);
  const t = telemetry.data;
  const scope = t === undefined ? null : scopeOf(t);

  return (
    <section class="module-view is-active" id="viewModule2" aria-label="Module 2: AI Telemetry and Burn">
      <div class="workspace-pad">
        <div class="module-head">
          <div>
            <div class="module-kicker mono">MODULE 02 &middot; AI STATUS, TELEMETRY &amp; KILL SWITCHES</div>
            <h1 class="module-title">AI Telemetry &amp; Burn</h1>
          </div>
          <div class="module-head-meta">
            <span class="meta-pill mono">
              {scope ?? '…'} &middot; {t === undefined ? '…' : `${String(t.window_days)}D`}
            </span>
          </div>
        </div>

        <div class={styles.split}>
          <section class="editorial-slab" aria-labelledby="m2GridTitle">
            <div class="slab-header">
              <div>
                <div class="slab-kicker mono">
                  LIVE SUBSYSTEM STATUS &middot;{' '}
                  {t === undefined ? '' : `${String(t.window_days)}-DAY WINDOW`}
                </div>
                <h2 class="slab-title" id="m2GridTitle">
                  Subsystem Grid
                </h2>
              </div>
            </div>
            {telemetry.isPending ? (
              <Loading what="the AI telemetry" />
            ) : telemetry.isError ? (
              <OpsProblem error={telemetry.error} onRetry={() => void telemetry.refetch()} />
            ) : (
              <SubsystemTable answer={telemetry.data} />
            )}
          </section>

          <section class="editorial-slab" aria-labelledby="m2CostTitle">
            <div class="slab-header">
              <div>
                <div class="slab-kicker mono">AI COST PER DAY (USD) &middot; FULL COST ROLES</div>
                <h2 class="slab-title" id="m2CostTitle">
                  Daily Burn
                </h2>
              </div>
            </div>
            {telemetry.isPending ? (
              <Loading what="the daily cost" />
            ) : telemetry.isError ? null : telemetry.data.daily_cost_usd === undefined ? (
              <Note testId="cost-restricted">
                Cost figures are part of the full telemetry view only (docs/08 RBAC).
              </Note>
            ) : (
              <DailyCost days={telemetry.data.daily_cost_usd} />
            )}
          </section>
        </div>

        <section class="editorial-slab" aria-labelledby="m2BreakersTitle">
          <div class="slab-header">
            <div>
              <div class="slab-kicker mono">
                AUTOMATED CFO &amp; SECURITY CIRCUIT BREAKERS &middot; CB-01–CB-06
              </div>
              <h2 class="slab-title" id="m2BreakersTitle">
                Circuit Breakers
              </h2>
            </div>
          </div>
          {breakers.isPending ? (
            <Loading what="the breakers" />
          ) : breakers.isError ? (
            <OpsProblem error={breakers.error} onRetry={() => void breakers.refetch()} />
          ) : breakers.data.breakers.length === 0 ? (
            <Note>No breaker is part of your role&rsquo;s view.</Note>
          ) : (
            <BreakerTable rows={breakers.data.breakers} caps={caps} />
          )}
        </section>

        <section class="editorial-slab" aria-labelledby="m2FlagsTitle">
          <div class="slab-header">
            <div>
              <div class="slab-kicker mono">
                EMERGENCY KILL SWITCHES &amp; RUNTIME CONTROLS &middot; system_feature_flag
              </div>
              <h2 class="slab-title" id="m2FlagsTitle">
                Feature Flags
              </h2>
            </div>
          </div>
          {flags.isPending ? (
            <Loading what="the flags" />
          ) : flags.isError ? (
            <OpsProblem error={flags.error} onRetry={() => void flags.refetch()} />
          ) : flags.data.flags.length === 0 ? (
            <Note testId="flags-empty">No flag is part of your role&rsquo;s view.</Note>
          ) : (
            <FlagTable rows={flags.data.flags} caps={caps} />
          )}
        </section>

        <section class="editorial-slab" aria-labelledby="m2UnitTitle">
          <div class="slab-header slab-header--compact">
            <div>
              <div class="slab-kicker mono">DOCS/08 MODULE 2 &middot; PER-SUBSYSTEM INSTRUMENTS</div>
              <h2 class="slab-title" id="m2UnitTitle">
                Unit Economics &amp; Subsystem Instruments
              </h2>
            </div>
          </div>
          <NotMeasured what="Revenue per paid application vs amortized AI cost by country tier; voice minutes and concurrent calls; verified Wiki nodes and reuse rate; validations per hour and override rate; pre-fill straight-through rate; e-mail classification confidence; counselor response time and escalation rate" />
        </section>
      </div>
    </section>
  );
}

function SubsystemTable({ answer }: { readonly answer: TelemetryAnswer }) {
  if (answer.subsystems.length === 0) return <Note>No AI call was recorded in the window.</Note>;
  const statusOnly = answer.subsystems.some((s) => s.status !== undefined);
  const outcomeKeys = [...new Set(answer.subsystems.flatMap((s) => Object.keys(s.outcomes ?? {})))].sort();
  return (
    <TableScroll label="AI subsystems over the window">
      <table class="swiss-table swiss-table--compact" data-testid="subsystem-table">
        <caption class={styles.srOnly}>AI subsystems over the window</caption>
        <thead>
          <tr>
            <th scope="col">SUBSYSTEM</th>
            {statusOnly ? (
              <th scope="col">STATUS</th>
            ) : (
              <>
                <th scope="col" class="num">
                  CALLS
                </th>
                {answer.subsystems.some((s) => s.cost_usd !== undefined) ? (
                  <th scope="col" class="num">
                    COST
                  </th>
                ) : null}
                <th scope="col">OUTCOMES</th>
              </>
            )}
          </tr>
        </thead>
        <tbody>
          {answer.subsystems.map((s) => (
            <tr key={s.subsystem}>
              <th scope="row" class="mono">
                {s.subsystem}
              </th>
              {statusOnly ? (
                <td>
                  <span
                    class={`semantic-pill semantic-pill--${STATUS_TONE[s.status ?? ''] ?? 'neutral'} mono`}
                  >
                    {s.status}
                  </span>
                </td>
              ) : (
                <>
                  <td class="num">{int(s.calls)}</td>
                  {s.cost_usd === undefined ? null : <td class="num">{usd(s.cost_usd)}</td>}
                  <td class={`mono ${styles.wrap}`}>
                    {outcomeKeys
                      .filter((k) => (s.outcomes?.[k] ?? 0) > 0)
                      .map((k) => `${k} ${int(s.outcomes?.[k])}`)
                      .join(' · ') || '—'}
                  </td>
                </>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </TableScroll>
  );
}

function DailyCost({
  days,
}: {
  readonly days: readonly { readonly day: string; readonly cost_usd: number }[];
}) {
  if (days.length === 0) return <Note>No AI cost was recorded in the window.</Note>;
  // the bars are scaled to the dearest day of the window (a drawing scale, not a figure); every value is the server's
  const max = Math.max(...days.map((d) => d.cost_usd));
  return (
    <div class="decomp-list" data-testid="daily-cost">
      {days.map((d) => (
        <div class="decomp-row" key={d.day}>
          <span class="mono">{d.day}</span>
          <div class="decomp-track">
            <Bar class="decomp-fill" pct={max === 0 ? 0 : (d.cost_usd / max) * 100} />
          </div>
          <span class="mono decomp-val">{usd(d.cost_usd)}</span>
        </div>
      ))}
    </div>
  );
}

function BreakerTable({
  rows,
  caps,
}: {
  readonly rows: readonly BreakerBoardRow[];
  readonly caps: ReadonlySet<string>;
}) {
  const clear = useDialogSubject<BreakerBoardRow>();
  const full = rows.some((b) => b.state !== undefined);
  return (
    <>
      <TableScroll label="Circuit breakers">
        <table class="swiss-table" data-testid="breaker-table">
          <caption class={styles.srOnly}>Circuit breakers</caption>
          <thead>
            <tr>
              <th scope="col">BREAKER</th>
              <th scope="col">STATE</th>
              {full ? (
                <>
                  <th scope="col">TRIPPED</th>
                  <th scope="col">LAST EVALUATED</th>
                  <th scope="col">METRICS</th>
                </>
              ) : null}
              <th scope="col">
                <span class={styles.srOnly}>Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((b) => {
              const tone = breakerTone(b);
              return (
                <tr key={b.breaker_id} data-breaker={b.breaker_id}>
                  <th scope="row">
                    <span class="mono">{b.breaker_id}</span>{' '}
                    <span class="muted-xs">{BREAKER_NAMES[b.breaker_id] ?? ''}</span>
                  </th>
                  <td>
                    <span class={`semantic-pill semantic-pill--${tone.tone} mono`}>{tone.word}</span>
                  </td>
                  {full ? (
                    <>
                      <td class="mono">{utc(b.tripped_at)}</td>
                      <td class="mono">{utc(b.last_evaluated_at)}</td>
                      <td class={`mono ${styles.wrap}`}>
                        {b.metrics === undefined || Object.keys(b.metrics).length === 0
                          ? '—'
                          : JSON.stringify(b.metrics)}
                      </td>
                    </>
                  ) : null}
                  <td>
                    {canClear(b, caps) ? (
                      <button type="button" class="btn-neutral btn-xs" onClick={() => clear.show(b)}>
                        Clear…<span class={styles.srOnly}> {b.breaker_id}</span>
                      </button>
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </TableScroll>
      {clear.subject === null ? null : (
        <BreakerClearModal key={clear.key} open={clear.open} breaker={clear.subject} onClose={clear.hide} />
      )}
    </>
  );
}

function ReasonInput({
  id,
  value,
  onInput,
  error,
  inputRef,
}: {
  readonly id: string;
  readonly value: string;
  readonly onInput: (v: string) => void;
  readonly error: string | null;
  readonly inputRef: { current: HTMLInputElement | null };
}) {
  return (
    <Field id={id} label="MANDATORY AUDIT REASON (MIN 3 CHARS)" error={error}>
      <input
        ref={inputRef}
        id={id}
        class={`filter-select ${styles.input}`}
        maxLength={500}
        autoComplete="off"
        value={value}
        onInput={(e) => onInput(e.currentTarget.value)}
        {...describedBy(id, error)}
      />
    </Field>
  );
}

function BreakerClearModal({
  open,
  breaker,
  onClose,
}: {
  readonly open: boolean;
  readonly breaker: BreakerBoardRow;
  readonly onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const ref = useRef<HTMLInputElement>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const id = breaker.breaker_id;
  return (
    <StepUpModal
      open={open}
      onClose={onClose}
      action="BREAKER_CLEAR"
      title={`Clear ${id} ${BREAKER_NAMES[id] ?? ''}`.trim()}
      verb="clear →"
      initialFocus={() => ref.current}
      form={
        <>
          <div class="grad-summary-strip mono">
            <span>{id}</span>
            <span>STATE: {breaker.state ?? breaker.status}</span>
            <span>TRIPPED: {utc(breaker.tripped_at)}</span>
          </div>
          <ReasonInput id="breakerReason" value={reason} onInput={setReason} error={error} inputRef={ref} />
        </>
      }
      build={() => {
        const e = staffReasonError(reason);
        setError(e);
        return e === null ? { breaker_id: id as 'CB-01', reason: reason.trim() } : null;
      }}
      effect={(p) =>
        `${p.breaker_id} returns to GREEN and whatever it held back resumes. The breaker re-trips by itself if its condition still holds. The clear and your reason are written to admin_audit_log.`
      }
      renderers={{
        breaker_id: (v) => <span class="mono">{visibleText(v)}</span>,
        reason: (v) => <SignedText value={v} />,
      }}
      send={(envelope, key) =>
        api.post<{ breaker_id: string; cleared: boolean }>(
          apiPath`/api/v1/admin/breakers/${id}/clear`,
          envelope,
          {
            idempotencyKey: key,
          },
        )
      }
      onDone={async (r) => {
        await queryClient.invalidateQueries({ queryKey: ['breakers'] });
        onClose();
        showToast(
          `${r.breaker_id} ${r.cleared ? 'CLEARED' : 'ALREADY GREEN'} (admin_audit_log)`,
          r.cleared
            ? 'The breaker is GREEN again.'
            : 'The breaker was already GREEN; the attempt is audited as a replay.',
        );
      }}
    />
  );
}

function FlagTable({
  rows,
  caps,
}: {
  readonly rows: readonly FlagRow[];
  readonly caps: ReadonlySet<string>;
}) {
  const change = useDialogSubject<FlagRow>();
  return (
    <>
      <TableScroll label="Feature flags">
        <table class="swiss-table" data-testid="flag-table">
          <caption class={styles.srOnly}>Feature flags</caption>
          <thead>
            <tr>
              <th scope="col">FLAG</th>
              <th scope="col">STATE</th>
              <th scope="col">SOURCE</th>
              <th scope="col">LAST REASON</th>
              <th scope="col">UPDATED</th>
              <th scope="col">
                <span class={styles.srOnly}>Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((f) => (
              <tr key={f.flag_key} data-flag={f.flag_key}>
                <th scope="row" class="mono">
                  {f.flag_key}
                </th>
                <td>
                  <span class={`semantic-pill semantic-pill--${f.enabled ? 'emerald' : 'neutral'} mono`}>
                    {f.enabled ? 'ON' : 'OFF'}
                  </span>
                </td>
                <td class="mono">{f.source}</td>
                <td class={styles.wrap}>{f.reason ?? '—'}</td>
                <td class="mono">{utc(f.updated_at)}</td>
                <td>
                  {canSetFlag(f, caps) ? (
                    <button type="button" class="btn-neutral btn-xs" onClick={() => change.show(f)}>
                      Turn {f.enabled ? 'off' : 'on'}…<span class={styles.srOnly}> {f.flag_key}</span>
                    </button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableScroll>
      {change.subject === null ? null : (
        <FlagModal key={change.key} open={change.open} flag={change.subject} onClose={change.hide} />
      )}
    </>
  );
}

function FlagModal({
  open,
  flag,
  onClose,
}: {
  readonly open: boolean;
  readonly flag: FlagRow;
  readonly onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const ref = useRef<HTMLInputElement>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const next = !flag.enabled;
  const common = {
    open,
    onClose,
    title: `Turn ${flag.flag_key} ${next ? 'on' : 'off'}`,
    verb: `turn ${next ? 'on' : 'off'} →`,
    initialFocus: () => ref.current,
    form: (
      <>
        <div class="grad-summary-strip mono">
          <span>{flag.flag_key}</span>
          <span>
            {flag.enabled ? 'ON' : 'OFF'} → {next ? 'ON' : 'OFF'}
          </span>
        </div>
        <ReasonInput id="flagReason" value={reason} onInput={setReason} error={error} inputRef={ref} />
      </>
    ),
    effect: () =>
      `${flag.flag_key} is turned ${next ? 'ON' : 'OFF'} for the whole platform at once. The change and your reason are written to admin_audit_log.`,
    onDone: async (r: { flag_key: string; enabled: boolean; changed: boolean }) => {
      await queryClient.invalidateQueries({ queryKey: ['flags'] });
      await queryClient.invalidateQueries({ queryKey: ['breakers'] });
      onClose();
      showToast(
        `${r.flag_key} ${r.enabled ? 'ON' : 'OFF'} (admin_audit_log)`,
        r.changed ? 'The flag changed.' : 'The flag already had this value; nothing changed.',
      );
    },
  };
  const send = <P,>(envelope: { readonly payload: P }, key: string) =>
    api.patch<{ flag_key: string; enabled: boolean; changed: boolean }>(
      apiPath`/api/v1/admin/flags/${flag.flag_key}`,
      envelope,
      { idempotencyKey: key },
    );
  const reasonOk = (): string | null => {
    const e = staffReasonError(reason);
    setError(e);
    return e === null ? reason.trim() : null;
  };
  // one action per flag: the dedicated `crawler.paused` is signed under its own action, every other flag under FLAG_SET
  return flag.step_up_action === 'CRAWLER_PAUSE_SET' ? (
    <StepUpModal
      {...common}
      action="CRAWLER_PAUSE_SET"
      build={() => {
        const r = reasonOk();
        return r === null ? null : { flag_key: 'crawler.paused' as const, enabled: next, reason: r };
      }}
      renderers={{
        flag_key: (v) => <span class="mono">{visibleText(v)}</span>,
        enabled: (v) => (v ? 'true (ON)' : 'false (OFF)'),
        reason: (v) => <SignedText value={v} />,
      }}
      send={send}
    />
  ) : (
    <StepUpModal
      {...common}
      action="FLAG_SET"
      build={() => {
        const r = reasonOk();
        return r === null ? null : { flag_key: flag.flag_key, enabled: next, reason: r };
      }}
      renderers={{
        flag_key: (v) => <span class="mono">{visibleText(v)}</span>,
        enabled: (v) => (v ? 'true (ON)' : 'false (OFF)'),
        reason: (v) => <SignedText value={v} />,
      }}
      send={send}
    />
  );
}
