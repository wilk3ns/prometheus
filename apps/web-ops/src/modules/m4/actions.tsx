import type { ApiPath } from '@prometheus/api-client';
import { apiPath } from '@prometheus/api-client';
import type { StepUpActionName } from '@prometheus/contracts';
import { useQueryClient } from '@tanstack/preact-query';
import type { ComponentChildren } from 'preact';
import { useRef, useState } from 'preact/hooks';
import { api } from '../../api';
import { showToast } from '../../toast';
import {
  Field,
  JsonValue,
  SignedText,
  StepUpModal,
  describedBy,
  jsonType as jsonTypeOf,
  visibleText,
  type PayloadRenderers,
  type StepUpPayloadOf,
} from '../../ui/actions';
import { newId } from '../../ui/format';
import styles from '../../ui/ops.module.css';
import {
  CRAWL_MODES,
  DESTINATION_COUNTRIES,
  FETCH_MODES,
  FIELD_PATH,
  HOST,
  HTTPS_URL,
  LAYER_HINTS,
  M4_KEY,
  ORG_KINDS,
  SEASON,
  SEED_URL,
  TARGET_KEY,
  WIKI_LAYERS,
  draftRequestId,
  fileRequest,
  settleDraft,
  parseFieldValue,
  valueAt,
  wikiReasonError,
  type AllowlistHost,
  type CrawlTarget,
  type NodeDetail,
  type QuarantineRow,
  type RequestAnswer,
  type SchemaProposal,
} from './data';

/**
 * The nine Wiki Studio requests (docs/08 Module 4; COMM-ARCH-T6-OPTION-B), every one through THE shared `StepUpModal`: the operator fills the
 * form, reviews the frozen payload (every key rendered), signs it with the passkey, and the ops-api stores the REQUEST (202). The
 * wiki-curator re-verifies the signature and decides; the request is filed in this session's list so its outcome can be read back.
 * Optional keys are OMITTED, never null (the payloads hash with JCS). Each `request_id` is minted once per opening (a retry is the same request).
 */

/** R7 H-4: a key is rendered as what is signed: a string as its (visible) text, anything else as typed JSON. */
const mono = (v: unknown) =>
  typeof v === 'string' ? <span class="mono">{visibleText(v)}</span> : <JsonValue value={v} />;
const text = (v: unknown) => (typeof v === 'string' ? <SignedText value={v} /> : <JsonValue value={v} />);

interface WikiModalProps<A extends StepUpActionName> {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly action: A;
  readonly title: string;
  readonly verb: string;
  readonly form: ComponentChildren;
  readonly build: () => StepUpPayloadOf<A> | null;
  readonly effect: (p: StepUpPayloadOf<A>) => ComponentChildren;
  readonly renderers: PayloadRenderers<StepUpPayloadOf<A>>;
  readonly path: ApiPath;
  readonly kind: string;
  readonly subject: string;
  readonly initialFocus?: () => HTMLElement | null;
}

function WikiModal<A extends StepUpActionName>(p: WikiModalProps<A>) {
  const queryClient = useQueryClient();
  return (
    <StepUpModal<A, RequestAnswer>
      open={p.open}
      onClose={p.onClose}
      action={p.action}
      title={p.title}
      verb={p.verb}
      form={p.form}
      build={() => {
        const built = p.build();
        if (built === null) return null;
        // the id of this drafted request: the same content signs the same request_id (R7 H-3)
        const { request_id: fresh, ...content } = built as { request_id: string } & Record<string, unknown>;
        return { ...built, request_id: draftRequestId(`${p.kind}:${JSON.stringify(content)}`, fresh) };
      }}
      onUnknown={(payload) => {
        // R7 M-4: no answer: the request may exist; it is listed with its id so its outcome can be checked
        fileRequest(
          { request_id: (payload as { request_id: string }).request_id, status: 'OUTCOME UNKNOWN' },
          p.kind,
          p.subject,
        );
      }}
      effect={(payload) => (
        <>
          {p.effect(payload as StepUpPayloadOf<A>)} This is a REQUEST: the wiki-curator, the only writer of
          the Wiki, re-verifies your signature and decides. Written to admin_audit_log.
        </>
      )}
      renderers={p.renderers}
      {...(p.initialFocus === undefined ? {} : { initialFocus: p.initialFocus })}
      send={(envelope, key) => api.post<RequestAnswer>(p.path, envelope, { idempotencyKey: key })}
      onDone={async (r, payload) => {
        const { request_id: _settled, ...content } = payload as { request_id: string } & Record<
          string,
          unknown
        >;
        settleDraft(`${p.kind}:${JSON.stringify(content)}`);
        fileRequest(r, p.kind, p.subject);
        await queryClient.invalidateQueries({ queryKey: [M4_KEY] });
        p.onClose();
        showToast(
          `WIKI REQUEST ${r.status} (admin_audit_log)`,
          `${p.kind} · ${p.subject}: the curator decides.`,
        );
      }}
    />
  );
}

function ReasonInput({
  id,
  value,
  onInput,
  error,
}: {
  readonly id: string;
  readonly value: string;
  readonly onInput: (v: string) => void;
  readonly error: string | undefined;
}) {
  return (
    <div class={styles.wide}>
      <Field id={id} label="MANDATORY REASON (MIN 3 CHARS)" error={error}>
        <input
          id={id}
          class={`filter-select ${styles.input}`}
          maxLength={500}
          autoComplete="off"
          value={value}
          onInput={(e) => onInput(e.currentTarget.value)}
          {...describedBy(id, error)}
        />
      </Field>
    </div>
  );
}

function SeasonInput({
  id,
  value,
  onInput,
  error,
  required = false,
}: {
  readonly id: string;
  readonly value: string;
  readonly onInput: (v: string) => void;
  readonly error: string | undefined;
  readonly required?: boolean;
}) {
  return (
    <Field
      id={id}
      label={required ? 'SEASON (YYYY-FALL / YYYY-SPRING)' : 'SEASON (OPTIONAL, YYYY-FALL / YYYY-SPRING)'}
      error={error}
    >
      <input
        id={id}
        class={`filter-select ${styles.input}`}
        autoComplete="off"
        placeholder="2027-FALL"
        value={value}
        onInput={(e) => onInput(e.currentTarget.value.toUpperCase())}
        {...describedBy(id, error)}
      />
    </Field>
  );
}

type Errors = Partial<Record<string, string>>;
const seasonError = (s: string, required: boolean): string | undefined =>
  s.trim() === ''
    ? required
      ? 'Choose the season.'
      : undefined
    : SEASON.test(s.trim())
      ? undefined
      : 'A season reads YYYY-FALL or YYYY-SPRING.';

/** WIKI_HUMAN_EDIT: one field of one node, with its official source and quote; the field is pinned LOCKED_BY_HUMAN (`lock: true`). */
export function HumanEditModal({
  open,
  node,
  onClose,
}: {
  readonly open: boolean;
  readonly node: NodeDetail;
  readonly onClose: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const [requestId] = useState(newId);
  const [path, setPath] = useState('');
  const [value, setValue] = useState('');
  const [source, setSource] = useState('');
  const [quote, setQuote] = useState('');
  const [season, setSeason] = useState('');
  const [reason, setReason] = useState('');
  const [e, setE] = useState<Errors>({});
  const current = path.trim() === '' ? undefined : valueAt(node.fields, path.trim());
  return (
    <WikiModal
      open={open}
      onClose={onClose}
      action="WIKI_HUMAN_EDIT"
      title={`Edit a field of ${node.layer} · ${node.node_key}`}
      verb="request edit →"
      kind="HUMAN_EDIT"
      subject={`${node.node_key} · ${path.trim()}`}
      path={apiPath`/api/v1/admin/wiki/nodes/${node.layer}/${node.node_key}/edits`}
      initialFocus={() => ref.current}
      form={
        <div class={styles.form}>
          <Field id="weField" label="FIELD PATH (e.g. deadlines.round_2)" error={e['path']}>
            <input
              ref={ref}
              id="weField"
              class={`filter-select ${styles.input}`}
              autoComplete="off"
              spellcheck={false}
              value={path}
              onInput={(ev) => setPath(ev.currentTarget.value)}
              {...describedBy('weField', e['path'])}
            />
          </Field>
          <SeasonInput id="weSeason" value={season} onInput={setSeason} error={e['season']} />
          <div class={styles.wide}>
            <p class="slab-hint" data-testid="edit-current">
              Current value:{' '}
              <span class="mono">
                {current === undefined ? '— (no such field yet)' : JSON.stringify(current)}
              </span>
              {node.locked_field_paths.includes(path.trim()) ? ' · already LOCKED_BY_HUMAN' : ''}
            </p>
          </div>
          <div class={styles.wide}>
            <Field id="weValue" label="NEW VALUE (JSON)" error={e['value']}>
              <textarea
                id="weValue"
                class={`filter-select ${styles.input} ${styles.textarea}`}
                spellcheck={false}
                value={value}
                onInput={(ev) => setValue(ev.currentTarget.value)}
                {...describedBy('weValue', e['value'])}
              />
            </Field>
          </div>
          <div class={styles.wide}>
            <Field id="weSource" label="OFFICIAL SOURCE URL (HTTPS)" error={e['source']}>
              <input
                id="weSource"
                class={`filter-select ${styles.input}`}
                autoComplete="off"
                spellcheck={false}
                value={source}
                onInput={(ev) => setSource(ev.currentTarget.value)}
                {...describedBy('weSource', e['source'])}
              />
            </Field>
          </div>
          <div class={styles.wide}>
            <Field id="weQuote" label="VERBATIM QUOTE FROM THE SOURCE" error={e['quote']}>
              <textarea
                id="weQuote"
                class={`filter-select ${styles.input} ${styles.textarea}`}
                maxLength={2000}
                value={quote}
                onInput={(ev) => setQuote(ev.currentTarget.value)}
                {...describedBy('weQuote', e['quote'])}
              />
            </Field>
          </div>
          <ReasonInput id="weReason" value={reason} onInput={setReason} error={e['reason']} />
        </div>
      }
      build={() => {
        const parsed = parseFieldValue(value);
        const next: Errors = {
          ...(FIELD_PATH.test(path.trim()) && path.trim().length <= 200
            ? {}
            : { path: 'A field path is lower-case words joined by dots.' }),
          ...(parsed.ok ? {} : { value: parsed.error }),
          ...(HTTPS_URL.test(source.trim()) && URL.canParse(source.trim())
            ? {}
            : { source: 'An https:// link to the official page (no user name in it).' }),
          ...(quote.trim().length >= 1
            ? {}
            : { quote: 'Paste the sentence of the source that states the value.' }),
          ...(seasonError(season, false) === undefined ? {} : { season: seasonError(season, false) }),
          ...(wikiReasonError(reason) === null ? {} : { reason: wikiReasonError(reason) ?? '' }),
        };
        setE(next);
        if (Object.keys(next).length > 0 || !parsed.ok) return null;
        return {
          request_id: requestId,
          layer: node.layer as (typeof WIKI_LAYERS)[number],
          node_key: node.node_key,
          ...(season.trim() === '' ? {} : { season: season.trim() }),
          reason: reason.trim(),
          kind: 'HUMAN_EDIT' as const,
          expected_version: node.version,
          field_path: path.trim(),
          value: parsed.value as StepUpPayloadOf<'WIKI_HUMAN_EDIT'>['value'],
          source_url: source.trim(),
          verbatim_quote: quote.trim(),
          lock: true as const,
        };
      }}
      effect={(p) => {
        const before = valueAt(node.fields, p.field_path);
        return (
          <>
            Asks the curator to set {p.field_path} of {p.node_key} (version {String(p.expected_version)}) and
            pin it LOCKED_BY_HUMAN, so later automated runs flag a diff instead of overwriting it. A newer
            version refuses it (REJECTED_STALE_VERSION).
            <span class={styles.diff} data-testid="edit-diff">
              before:{' '}
              {before === undefined ? '(no such field)' : `${jsonTypeOf(before)} ${JSON.stringify(before)}`}
              {'\n'}after: {jsonTypeOf(p.value)} {visibleText(JSON.stringify(p.value))}
            </span>
          </>
        );
      }}
      renderers={{
        request_id: mono,
        layer: mono,
        node_key: mono,
        season: mono,
        reason: text,
        kind: mono,
        expected_version: mono,
        field_path: mono,
        value: (v) => <JsonValue value={v} />,
        source_url: mono,
        verbatim_quote: text,
        lock: mono,
      }}
    />
  );
}

/** WIKI_MANUAL_QUARANTINE: the node stops feeding answers until a human releases it (urgent; the curator applies it first). */
export function QuarantineModal({
  open,
  node,
  onClose,
}: {
  readonly open: boolean;
  readonly node: NodeDetail;
  readonly onClose: () => void;
}) {
  const [requestId] = useState(newId);
  const [season, setSeason] = useState('');
  const [reason, setReason] = useState('');
  const [e, setE] = useState<Errors>({});
  return (
    <WikiModal
      open={open}
      onClose={onClose}
      action="WIKI_MANUAL_QUARANTINE"
      title={`Quarantine ${node.layer} · ${node.node_key}`}
      verb="request quarantine →"
      kind="QUARANTINE_URGENT"
      subject={node.node_key}
      path={apiPath`/api/v1/admin/wiki/quarantines/${node.layer}/${node.node_key}`}
      form={
        <div class={styles.form}>
          <SeasonInput id="wqSeason" value={season} onInput={setSeason} error={e['season']} />
          <ReasonInput id="wqReason" value={reason} onInput={setReason} error={e['reason']} />
        </div>
      }
      build={() => {
        const next: Errors = {
          ...(seasonError(season, false) === undefined ? {} : { season: seasonError(season, false) }),
          ...(wikiReasonError(reason) === null ? {} : { reason: wikiReasonError(reason) ?? '' }),
        };
        setE(next);
        if (Object.keys(next).length > 0) return null;
        return {
          request_id: requestId,
          layer: node.layer as (typeof WIKI_LAYERS)[number],
          node_key: node.node_key,
          ...(season.trim() === '' ? {} : { season: season.trim() }),
          reason: reason.trim(),
          kind: 'QUARANTINE_URGENT' as const,
        };
      }}
      effect={(p) =>
        `Asks the curator to quarantine ${p.node_key}: it stops feeding answers until it is released.`
      }
      renderers={{ request_id: mono, layer: mono, node_key: mono, season: mono, reason: text, kind: mono }}
    />
  );
}

/** WIKI_UNQUARANTINE of the quarantined version (a newer version refuses it). */
export function ReleaseModal({
  open,
  row,
  onClose,
}: {
  readonly open: boolean;
  readonly row: QuarantineRow;
  readonly onClose: () => void;
}) {
  const [requestId] = useState(newId);
  const [season, setSeason] = useState('');
  const [reason, setReason] = useState('');
  const [e, setE] = useState<Errors>({});
  return (
    <WikiModal
      open={open}
      onClose={onClose}
      action="WIKI_UNQUARANTINE"
      title={`Release ${row.layer} · ${row.node_key}`}
      verb="request release →"
      kind="UNQUARANTINE"
      subject={row.node_key}
      path={apiPath`/api/v1/admin/wiki/quarantines/${row.layer}/${row.node_key}/release`}
      form={
        <div class={styles.form}>
          <SeasonInput id="wrSeason" value={season} onInput={setSeason} error={e['season']} />
          <ReasonInput id="wrReason" value={reason} onInput={setReason} error={e['reason']} />
        </div>
      }
      build={() => {
        const next: Errors = {
          ...(seasonError(season, false) === undefined ? {} : { season: seasonError(season, false) }),
          ...(wikiReasonError(reason) === null ? {} : { reason: wikiReasonError(reason) ?? '' }),
        };
        setE(next);
        if (Object.keys(next).length > 0) return null;
        return {
          request_id: requestId,
          layer: row.layer as (typeof WIKI_LAYERS)[number],
          node_key: row.node_key,
          ...(season.trim() === '' ? {} : { season: season.trim() }),
          reason: reason.trim(),
          kind: 'UNQUARANTINE' as const,
          expected_version: row.version,
        };
      }}
      effect={(p) =>
        `Asks the curator to release ${p.node_key} at version ${String(p.expected_version)}: it feeds answers again.`
      }
      renderers={{
        request_id: mono,
        layer: mono,
        node_key: mono,
        season: mono,
        reason: text,
        kind: mono,
        expected_version: mono,
      }}
    />
  );
}

/** WIKI_SCHEMA_DECISION: accept (the curator models the field) or reject a proposed field. */
export function SchemaDecisionModal({
  open,
  proposal,
  onClose,
}: {
  readonly open: boolean;
  readonly proposal: SchemaProposal;
  readonly onClose: () => void;
}) {
  const [requestId] = useState(newId);
  const [decision, setDecision] = useState<'ACCEPTED' | 'REJECTED' | ''>('');
  const [reason, setReason] = useState('');
  const [e, setE] = useState<Errors>({});
  return (
    <WikiModal
      open={open}
      onClose={onClose}
      action="WIKI_SCHEMA_DECISION"
      title={`Decide the proposed field ${proposal.layer} · ${proposal.field_path}`}
      verb="request decision →"
      kind="SCHEMA_DECISION"
      subject={proposal.field_path}
      path={apiPath`/api/v1/admin/wiki/schema-proposals/${proposal.id}/decision`}
      form={
        <div class={styles.form}>
          <Field id="wsDecision" label="DECISION" error={e['decision']}>
            <select
              id="wsDecision"
              class="filter-select"
              value={decision}
              onChange={(ev) => setDecision(ev.currentTarget.value as 'ACCEPTED' | 'REJECTED' | '')}
              {...describedBy('wsDecision', e['decision'])}
            >
              <option value="">Choose…</option>
              <option value="ACCEPTED">ACCEPTED — promote to the Wiki schema</option>
              <option value="REJECTED">REJECTED — out of scope</option>
            </select>
          </Field>
          <ReasonInput id="wsReason" value={reason} onInput={setReason} error={e['reason']} />
        </div>
      }
      build={() => {
        const next: Errors = {
          ...(decision === '' ? { decision: 'Choose accept or reject.' } : {}),
          ...(wikiReasonError(reason) === null ? {} : { reason: wikiReasonError(reason) ?? '' }),
        };
        setE(next);
        if (decision === '' || Object.keys(next).length > 0) return null;
        return {
          request_id: requestId,
          kind: 'SCHEMA_DECISION' as const,
          candidate_id: proposal.id,
          decision,
          reason: reason.trim(),
        };
      }}
      effect={(p) => `Asks the curator to record ${p.decision} for proposed field ${proposal.field_path}.`}
      renderers={{ request_id: mono, kind: mono, candidate_id: mono, decision: mono, reason: text }}
    />
  );
}

/** WIKI_DISPLAY_NAMES_EDIT of a UNIVERSITY node: its names in az / ru / en. */
export function DisplayNamesModal({
  open,
  node,
  onClose,
}: {
  readonly open: boolean;
  readonly node: NodeDetail;
  readonly onClose: () => void;
}) {
  const [requestId] = useState(newId);
  const [names, setNames] = useState({ az: '', ru: '', en: '' });
  const [reason, setReason] = useState('');
  const [e, setE] = useState<Errors>({});
  return (
    <WikiModal
      open={open}
      onClose={onClose}
      action="WIKI_DISPLAY_NAMES_EDIT"
      title={`Display names of ${node.node_key}`}
      verb="request names →"
      kind="DISPLAY_NAMES_EDIT"
      subject={node.node_key}
      path={apiPath`/api/v1/admin/universities/${node.node_key}/display-names`}
      form={
        <div class={styles.form}>
          {(['az', 'ru', 'en'] as const).map((l) => (
            <Field key={l} id={`wn${l}`} label={`NAME (${l.toUpperCase()})`} error={e[l]}>
              <input
                id={`wn${l}`}
                class={`filter-select ${styles.input}`}
                maxLength={200}
                autoComplete="off"
                value={names[l]}
                onInput={(ev) => setNames({ ...names, [l]: ev.currentTarget.value })}
                {...describedBy(`wn${l}`, e[l])}
              />
            </Field>
          ))}
          <ReasonInput id="wnReason" value={reason} onInput={setReason} error={e['reason']} />
        </div>
      }
      build={() => {
        const next: Errors = {
          ...Object.fromEntries(
            (['az', 'ru', 'en'] as const)
              .filter((l) => names[l].trim() === '')
              .map((l) => [l, 'Type the name.']),
          ),
          ...(wikiReasonError(reason) === null ? {} : { reason: wikiReasonError(reason) ?? '' }),
        };
        setE(next);
        if (Object.keys(next).length > 0) return null;
        return {
          request_id: requestId,
          kind: 'DISPLAY_NAMES_EDIT' as const,
          layer: 'UNIVERSITY' as const,
          node_key: node.node_key,
          expected_version: node.version,
          display_names: { az: names.az.trim(), ru: names.ru.trim(), en: names.en.trim() },
          reason: reason.trim(),
        };
      }}
      effect={(p) =>
        `Asks the curator to set the az / ru / en names of ${p.node_key} (version ${String(p.expected_version)}).`
      }
      renderers={{
        request_id: mono,
        kind: mono,
        layer: mono,
        node_key: mono,
        expected_version: mono,
        display_names: mono,
        reason: text,
      }}
    />
  );
}

/** WIKI_ALLOWLIST_UPSERT (SUPER_ADMIN only, lock L9): add a host or change one (soft-disable with active = false). */
export function AllowlistModal({
  open,
  row,
  onClose,
}: {
  readonly open: boolean;
  readonly row: AllowlistHost | null;
  readonly onClose: () => void;
}) {
  const [requestId] = useState(newId);
  const [host, setHost] = useState(row?.host ?? '');
  const [country, setCountry] = useState(row?.country_iso2 ?? '');
  const [org, setOrg] = useState(row?.org_kind ?? '');
  const [subs, setSubs] = useState(row?.allow_subdomains ?? false);
  const [mode, setMode] = useState(row?.default_fetch_mode ?? 'HTTP_FIRST');
  const [active, setActive] = useState(row?.active ?? true);
  const [notes, setNotes] = useState(row?.notes ?? '');
  const [reason, setReason] = useState('');
  const [e, setE] = useState<Errors>({});
  return (
    <WikiModal
      open={open}
      onClose={onClose}
      action="WIKI_ALLOWLIST_UPSERT"
      title={row === null ? 'Add an official host' : `Change ${row.host}`}
      verb="request host →"
      kind="ALLOWLIST_UPSERT"
      subject={host.trim()}
      path={apiPath`/api/v1/admin/wiki/allowlist`}
      form={
        <div class={styles.form}>
          <Field id="waHost" label="HOST (ASCII, LOWER CASE)" error={e['host']}>
            <input
              id="waHost"
              class={`filter-select ${styles.input}`}
              autoComplete="off"
              spellcheck={false}
              readOnly={row !== null}
              value={host}
              onInput={(ev) => setHost(ev.currentTarget.value.toLowerCase())}
              {...describedBy('waHost', e['host'])}
            />
          </Field>
          <Field id="waCountry" label="COUNTRY" error={e['country']}>
            <select
              id="waCountry"
              class="filter-select"
              value={country}
              onChange={(ev) => setCountry(ev.currentTarget.value)}
              {...describedBy('waCountry', e['country'])}
            >
              <option value="">Choose…</option>
              {DESTINATION_COUNTRIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </Field>
          <Field id="waOrg" label="ORGANISATION KIND" error={e['org']}>
            <select
              id="waOrg"
              class="filter-select"
              value={org}
              onChange={(ev) => setOrg(ev.currentTarget.value)}
              {...describedBy('waOrg', e['org'])}
            >
              <option value="">Choose…</option>
              {ORG_KINDS.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </Field>
          <Field id="waMode" label="DEFAULT FETCH MODE">
            <select
              id="waMode"
              class="filter-select"
              value={mode}
              onChange={(ev) => setMode(ev.currentTarget.value)}
            >
              {FETCH_MODES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </Field>
          <label class={styles.check}>
            <input type="checkbox" checked={subs} onChange={(ev) => setSubs(ev.currentTarget.checked)} />{' '}
            Allow subdomains
          </label>
          <label class={styles.check}>
            <input type="checkbox" checked={active} onChange={(ev) => setActive(ev.currentTarget.checked)} />{' '}
            Active (untick to soft-disable)
          </label>
          <div class={styles.wide}>
            <Field id="waNotes" label="NOTES (OPTIONAL)">
              <input
                id="waNotes"
                class={`filter-select ${styles.input}`}
                maxLength={500}
                value={notes}
                onInput={(ev) => setNotes(ev.currentTarget.value)}
              />
            </Field>
          </div>
          <ReasonInput id="waReason" value={reason} onInput={setReason} error={e['reason']} />
        </div>
      }
      build={() => {
        const h = host.trim();
        const next: Errors = {
          ...(h.length >= 4 && h.length <= 253 && HOST.test(h)
            ? {}
            : { host: 'A host is 4–253 characters: a–z, 0–9, dots and hyphens (punycode for others).' }),
          ...(country === '' ? { country: 'Choose the country.' } : {}),
          ...(org === '' ? { org: 'Choose the organisation kind.' } : {}),
          ...(wikiReasonError(reason) === null ? {} : { reason: wikiReasonError(reason) ?? '' }),
        };
        setE(next);
        if (Object.keys(next).length > 0) return null;
        return {
          request_id: requestId,
          kind: 'ALLOWLIST_UPSERT' as const,
          host: h,
          country_iso2: country as (typeof DESTINATION_COUNTRIES)[number],
          org_kind: org as (typeof ORG_KINDS)[number],
          allow_subdomains: subs,
          default_fetch_mode: mode as (typeof FETCH_MODES)[number],
          active,
          ...(notes.trim() === '' ? {} : { notes: notes.trim() }),
          reason: reason.trim(),
        };
      }}
      effect={(p) =>
        `Asks the curator to ${p.active ? 'allow' : 'soft-disable'} ${p.host} for the crawler and the counselor's links. The curator re-checks the host policy (public suffix, shared hosting, base domain).`
      }
      renderers={{
        request_id: mono,
        kind: mono,
        host: mono,
        country_iso2: mono,
        org_kind: mono,
        allow_subdomains: mono,
        default_fetch_mode: mono,
        active: mono,
        notes: text,
        reason: text,
      }}
    />
  );
}

/** WIKI_CRAWL_TARGET_UPSERT: a seed target (seed URLs only on active allow-listed hosts; depth <= 3, pages <= 50). */
export function TargetModal({
  open,
  row,
  onClose,
}: {
  readonly open: boolean;
  readonly row: CrawlTarget | null;
  readonly onClose: () => void;
}) {
  const [requestId] = useState(newId);
  const [key, setKey] = useState(row?.target_key ?? '');
  const [country, setCountry] = useState(row?.country_iso2 ?? '');
  const [hint, setHint] = useState(row?.layer_hint ?? '');
  const [seeds, setSeeds] = useState((row?.seed_urls ?? []).join('\n'));
  const [depth, setDepth] = useState(String(row?.max_depth ?? 1));
  const [pages, setPages] = useState(String(row?.max_pages ?? 10));
  const [active, setActive] = useState(row?.active ?? true);
  const [boundLayer, setBoundLayer] = useState(row?.bound_layer ?? '');
  const [boundKey, setBoundKey] = useState(row?.bound_node_key ?? '');
  const [season, setSeason] = useState(row?.season ?? '');
  const [reason, setReason] = useState('');
  const [e, setE] = useState<Errors>({});
  return (
    <WikiModal
      open={open}
      onClose={onClose}
      action="WIKI_CRAWL_TARGET_UPSERT"
      title={row === null ? 'Add a crawl target' : `Change ${row.target_key}`}
      verb="request target →"
      kind="CRAWL_TARGET_UPSERT"
      subject={key.trim()}
      path={apiPath`/api/v1/admin/wiki/crawl-targets`}
      form={
        <div class={styles.form}>
          <Field id="wtKey" label="TARGET KEY (org:program:season)" error={e['key']}>
            <input
              id="wtKey"
              class={`filter-select ${styles.input}`}
              autoComplete="off"
              spellcheck={false}
              readOnly={row !== null}
              value={key}
              onInput={(ev) => setKey(ev.currentTarget.value)}
              {...describedBy('wtKey', e['key'])}
            />
          </Field>
          <Field id="wtCountry" label="COUNTRY" error={e['country']}>
            <select
              id="wtCountry"
              class="filter-select"
              value={country}
              onChange={(ev) => setCountry(ev.currentTarget.value)}
              {...describedBy('wtCountry', e['country'])}
            >
              <option value="">Choose…</option>
              {DESTINATION_COUNTRIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </Field>
          <Field id="wtHint" label="LAYER HINT" error={e['hint']}>
            <select
              id="wtHint"
              class="filter-select"
              value={hint}
              onChange={(ev) => setHint(ev.currentTarget.value)}
              {...describedBy('wtHint', e['hint'])}
            >
              <option value="">Choose…</option>
              {LAYER_HINTS.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </Field>
          <SeasonInput id="wtSeason" value={season} onInput={setSeason} error={e['season']} />
          <div class={styles.wide}>
            <Field id="wtSeeds" label="SEED URLS (ONE PER LINE, 1–20)" error={e['seeds']}>
              <textarea
                id="wtSeeds"
                class={`filter-select ${styles.input} ${styles.textarea}`}
                spellcheck={false}
                value={seeds}
                onInput={(ev) => setSeeds(ev.currentTarget.value)}
                {...describedBy('wtSeeds', e['seeds'])}
              />
            </Field>
          </div>
          <Field id="wtDepth" label="MAX DEPTH (0–3)" error={e['depth']}>
            <input
              id="wtDepth"
              class={`filter-select ${styles.input}`}
              inputMode="numeric"
              value={depth}
              onInput={(ev) => setDepth(ev.currentTarget.value)}
              {...describedBy('wtDepth', e['depth'])}
            />
          </Field>
          <Field id="wtPages" label="MAX PAGES (1–50)" error={e['pages']}>
            <input
              id="wtPages"
              class={`filter-select ${styles.input}`}
              inputMode="numeric"
              value={pages}
              onInput={(ev) => setPages(ev.currentTarget.value)}
              {...describedBy('wtPages', e['pages'])}
            />
          </Field>
          <Field id="wtBoundLayer" label="BOUND LAYER (OPTIONAL)" error={e['bound']}>
            <select
              id="wtBoundLayer"
              class="filter-select"
              value={boundLayer}
              onChange={(ev) => setBoundLayer(ev.currentTarget.value)}
              {...describedBy('wtBoundLayer', e['bound'])}
            >
              <option value="">None</option>
              {WIKI_LAYERS.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </Field>
          <Field id="wtBoundKey" label="BOUND NODE KEY (WITH THE LAYER)">
            <input
              id="wtBoundKey"
              class={`filter-select ${styles.input}`}
              autoComplete="off"
              spellcheck={false}
              value={boundKey}
              onInput={(ev) => setBoundKey(ev.currentTarget.value)}
            />
          </Field>
          <label class={styles.check}>
            <input type="checkbox" checked={active} onChange={(ev) => setActive(ev.currentTarget.checked)} />{' '}
            Active (untick to pause this target)
          </label>
          <ReasonInput id="wtReason" value={reason} onInput={setReason} error={e['reason']} />
        </div>
      }
      build={() => {
        const urls = seeds
          .split('\n')
          .map((s) => s.trim())
          .filter((s) => s !== '');
        const d = /^\d$/.test(depth.trim()) ? Number(depth.trim()) : NaN;
        const n = /^\d{1,2}$/.test(pages.trim()) ? Number(pages.trim()) : NaN;
        const k = key.trim();
        const next: Errors = {
          ...(TARGET_KEY.test(k) && k.length <= 120
            ? {}
            : { key: "A target key looks like 'org:program:season' (lower case)." }),
          ...(country === '' ? { country: 'Choose the country.' } : {}),
          ...(hint === '' ? { hint: 'Choose the layer hint.' } : {}),
          ...(urls.length >= 1 && urls.length <= 20 && urls.every((u) => SEED_URL.test(u) && u.length <= 1024)
            ? {}
            : {
                seeds:
                  '1 to 20 http(s) links, one per line (on active allow-listed hosts: the server checks).',
              }),
          ...(d >= 0 && d <= 3 ? {} : { depth: 'A whole number from 0 to 3.' }),
          ...(n >= 1 && n <= 50 ? {} : { pages: 'A whole number from 1 to 50.' }),
          ...((boundLayer === '') === (boundKey.trim() === '')
            ? {}
            : { bound: 'A bound layer and node key are given together or not at all.' }),
          ...(seasonError(season, false) === undefined ? {} : { season: seasonError(season, false) }),
          ...(wikiReasonError(reason) === null ? {} : { reason: wikiReasonError(reason) ?? '' }),
        };
        setE(next);
        if (Object.keys(next).length > 0) return null;
        return {
          request_id: requestId,
          kind: 'CRAWL_TARGET_UPSERT' as const,
          target_key: k,
          country_iso2: country as (typeof DESTINATION_COUNTRIES)[number],
          layer_hint: hint as (typeof LAYER_HINTS)[number],
          seed_urls: urls,
          max_depth: d,
          max_pages: n,
          active,
          ...(boundLayer === ''
            ? {}
            : { bound_layer: boundLayer as (typeof WIKI_LAYERS)[number], bound_node_key: boundKey.trim() }),
          ...(season.trim() === '' ? {} : { season: season.trim() }),
          reason: reason.trim(),
        };
      }}
      effect={(p) =>
        `Asks the curator to ${p.active ? 'save' : 'pause'} crawl target ${p.target_key} (${String(p.seed_urls.length)} seed link(s), depth ${String(p.max_depth)}, ${String(p.max_pages)} pages).`
      }
      renderers={{
        request_id: mono,
        kind: mono,
        target_key: mono,
        country_iso2: mono,
        layer_hint: mono,
        seed_urls: mono,
        max_depth: mono,
        max_pages: mono,
        active: mono,
        bound_layer: mono,
        bound_node_key: mono,
        season: mono,
        reason: text,
      }}
    />
  );
}

/** WIKI_CRAWL_TRIGGER: an on-demand crawl of one target. */
export function TriggerModal({
  open,
  target,
  onClose,
}: {
  readonly open: boolean;
  readonly target: CrawlTarget;
  readonly onClose: () => void;
}) {
  const [requestId] = useState(newId);
  const [mode, setMode] = useState<(typeof CRAWL_MODES)[number]>('CRAWL_ONLY');
  const [season, setSeason] = useState(target.season ?? '');
  const [reason, setReason] = useState('');
  const [e, setE] = useState<Errors>({});
  return (
    <WikiModal
      open={open}
      onClose={onClose}
      action="WIKI_CRAWL_TRIGGER"
      title={`Crawl ${target.target_key} now`}
      verb="request crawl →"
      kind="CRAWL_RUN_TRIGGER"
      subject={target.target_key}
      path={apiPath`/api/v1/admin/wiki/crawl-runs`}
      form={
        <div class={styles.form}>
          <Field id="wcMode" label="MODE">
            <select
              id="wcMode"
              class="filter-select"
              value={mode}
              onChange={(ev) => setMode(ev.currentTarget.value as (typeof CRAWL_MODES)[number])}
            >
              {CRAWL_MODES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </Field>
          <SeasonInput id="wcSeason" value={season} onInput={setSeason} error={e['season']} />
          <ReasonInput id="wcReason" value={reason} onInput={setReason} error={e['reason']} />
        </div>
      }
      build={() => {
        const next: Errors = {
          ...(seasonError(season, false) === undefined ? {} : { season: seasonError(season, false) }),
          ...(wikiReasonError(reason) === null ? {} : { reason: wikiReasonError(reason) ?? '' }),
        };
        setE(next);
        if (Object.keys(next).length > 0) return null;
        return {
          request_id: requestId,
          kind: 'CRAWL_RUN_TRIGGER' as const,
          target_key: target.target_key,
          mode,
          ...(season.trim() === '' ? {} : { season: season.trim() }),
          reason: reason.trim(),
        };
      }}
      effect={(p) =>
        `Asks the curator to queue a ${p.mode} run of ${p.target_key}. Its progress shows in Crawl runs.`
      }
      renderers={{ request_id: mono, kind: mono, target_key: mono, mode: mono, season: mono, reason: text }}
    />
  );
}

/** WIKI_SEASONAL_BUILD: the WF-19 build of one season (optionally one country). */
export function SeasonalBuildModal({
  open,
  onClose,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
}) {
  const [requestId] = useState(newId);
  const [season, setSeason] = useState('');
  const [country, setCountry] = useState('');
  const [reason, setReason] = useState('');
  const [e, setE] = useState<Errors>({});
  return (
    <WikiModal
      open={open}
      onClose={onClose}
      action="WIKI_SEASONAL_BUILD"
      title="Launch a seasonal build"
      verb="request build →"
      kind="SEASONAL_BUILD_TRIGGER"
      subject={`${season.trim()}${country === '' ? '' : ` · ${country}`}`}
      path={apiPath`/api/v1/admin/wiki/seasonal-build`}
      form={
        <div class={styles.form}>
          <SeasonInput id="wbSeason" value={season} onInput={setSeason} error={e['season']} required />
          <Field id="wbCountry" label="COUNTRY (OPTIONAL)">
            <select
              id="wbCountry"
              class="filter-select"
              value={country}
              onChange={(ev) => setCountry(ev.currentTarget.value)}
            >
              <option value="">Every country</option>
              {DESTINATION_COUNTRIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </Field>
          <ReasonInput id="wbReason" value={reason} onInput={setReason} error={e['reason']} />
        </div>
      }
      build={() => {
        const next: Errors = {
          ...(seasonError(season, true) === undefined ? {} : { season: seasonError(season, true) }),
          ...(wikiReasonError(reason) === null ? {} : { reason: wikiReasonError(reason) ?? '' }),
        };
        setE(next);
        if (Object.keys(next).length > 0) return null;
        return {
          request_id: requestId,
          kind: 'SEASONAL_BUILD_TRIGGER' as const,
          season: season.trim(),
          ...(country === '' ? {} : { country_iso2: country as (typeof DESTINATION_COUNTRIES)[number] }),
          reason: reason.trim(),
        };
      }}
      effect={(p) =>
        `Asks the curator to queue the WF-19 seasonal build of ${p.season}${p.country_iso2 === undefined ? ' for every country' : ` for ${p.country_iso2}`}.`
      }
      renderers={{ request_id: mono, kind: mono, season: mono, country_iso2: mono, reason: text }}
    />
  );
}
