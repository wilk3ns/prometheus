import { apiPath, failureView } from '@prometheus/api-client';
import type { ProfileView as ProfileData } from '@prometheus/contracts';
import { useQuery, useQueryClient } from '@tanstack/preact-query';
import { useState } from 'preact/hooks';
import { ageOn } from '../age';
import { profileQuery } from '../data';
import { m } from '../i18n';
import { locale } from '../locale';
import { failureText } from '../regulated';
import { session } from '../session/app-session';
import { STUDIO_COPY } from './studio-copy';
import './mb5.css';
import { sessionEpoch, stillCurrent } from '../forget';

/** The academic fields of the mockup form, in its order (`profile.degree` ... `profile.budget`). */
const ACADEMIC = ['degree', 'diploma', 'gpa', 'ielts', 'budget'] as const;

/**
 * Academic profile: PORT of vault mockup/dashboard.html `#viewProfile` (view header; `form.surface-card.profile-form` > `.profile-form-grid`
 * of six `.field-group`s, the `.profile-toggle-row` with the `.switch-btn[role=switch]`, `.profile-form-foot` with the save button and the
 * `.profile-saved-status` line). Over the mockup:
 *  - real data: the name is the account's `full_name_latin` (`GET /profile`), saved by `PUT /profile`; the under-18 switch shows the age
 *    from the date of birth (read-only: the Profile Gate set it, and the server derives every guardian rule from it);
 *  - the five academic fields have no read or write route after the intake (CONTRACT_GAP: profile academic slots + re-match): they are
 *    drawn read-only with the studio "From your Stage 1 call" value and a note, never with sample values;
 *  - REPLACED (data-copy-pending): `profile.sub`, `profile.save`, `profile.savedMsg` promise a live re-match this form cannot do.
 */
export function ProfileView() {
  const mock = m.value;
  const shown = locale.value;
  const copy = STUDIO_COPY[shown];
  const queryClient = useQueryClient();
  const profile = useQuery(profileQuery());
  const data = profile.data;
  const [draft, setDraft] = useState<string | null>(null);
  const [state, setState] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [error, setError] = useState<string | null>(null);
  const name = draft ?? data?.full_name_latin ?? '';
  const age = data?.dob === null || data?.dob === undefined ? null : ageOn(data.dob);
  const minor = age !== null && age < 18;

  const save = async (event: Event): Promise<void> => {
    event.preventDefault();
    if (state === 'saving' || data === undefined) return;
    const next = name.trim();
    setError(null);
    setState('saving');
    // M-B5 M-40: the answer belongs to the session that saved; never written into the next account's cache
    const epoch = sessionEpoch();
    try {
      const saved = await session.api.put<ProfileData>(apiPath`/api/v1/profile`, { full_name_latin: next });
      if (!stillCurrent(epoch)) return;
      queryClient.setQueryData(profileQuery().queryKey, saved);
      setDraft(null);
      setState('saved');
    } catch (failure) {
      if (!stillCurrent(epoch)) return;
      const text = failureText(failureView(failure));
      setError(text === null ? copy.failed : `${text.title}. ${text.body}`);
      setState('idle');
    }
  };

  return (
    <section class="view-pane" id="viewProfile" aria-labelledby="viewProfileTitle">
      <header class="view-header">
        <p class="view-kicker">{mock['profile.kicker']}</p>
        <h1 class="view-title" id="viewProfileTitle">
          {mock['profile.title']}
        </h1>
        <p class="view-sub" data-copy-pending="mb5-replaced">
          {copy.profile.sub}
        </p>
      </header>

      {profile.isError && (
        <div class="empty-surface" role="alert" data-copy-pending="mb5-state">
          <h2>{copy.failed}</h2>
          <button type="button" class="btn-charcoal-md" onClick={() => void profile.refetch()}>
            {copy.retry}
          </button>
        </div>
      )}

      <form class="surface-card profile-form" id="profileEditForm" onSubmit={(e) => void save(e)} noValidate>
        <div class="profile-form-grid">
          <div class="field-group">
            <label class="field-label" for="profNameInput">
              {mock['profile.name']}
            </label>
            <input
              type="text"
              class="field-input"
              id="profNameInput"
              required
              autoComplete="name"
              maxLength={200}
              value={name}
              disabled={data === undefined}
              aria-describedby="profNameHint"
              aria-invalid={error !== null ? true : undefined}
              onInput={(e) => {
                setDraft(e.currentTarget.value);
                setState('idle');
              }}
            />
            <span class="profile-field-hint" id="profNameHint" data-copy-pending="mb5-state">
              {copy.profile.nameLatin}
            </span>
          </div>
          {ACADEMIC.map((field) => (
            <div class="field-group" key={field}>
              <label class="field-label" for={`prof-${field}`}>
                {mock[`profile.${field}`]}
              </label>
              <input
                type="text"
                class="field-input"
                id={`prof-${field}`}
                readOnly
                aria-describedby="profIntakeNote"
                placeholder={copy.profile.fromIntake}
                data-copy-pending="mb5-state"
              />
            </div>
          ))}
        </div>
        <p class="profile-field-hint" id="profIntakeNote" data-copy-pending="mb5-state">
          {copy.profile.intakeNote}
        </p>

        <div class="profile-toggle-row">
          <div>
            <strong class="toggle-title" id="profMinorTitle">
              {mock['profile.minorTitle']}
            </strong>
            <p class="toggle-desc">
              {mock['profile.minorDesc']}{' '}
              <span data-copy-pending="mb5-state">{copy.profile.minorFromDob}</span>
            </p>
          </div>
          <button
            type="button"
            class="switch-btn"
            id="profMinorSwitch"
            role="switch"
            aria-checked={minor}
            aria-labelledby="profMinorTitle"
            aria-readonly="true"
            aria-disabled="true"
          >
            <span class="switch-thumb" />
          </button>
        </div>

        <div class="profile-form-foot">
          <button
            type="submit"
            class="btn-charcoal-md"
            id="saveProfileBtn"
            data-copy-pending="mb5-replaced"
            aria-busy={state === 'saving' ? true : undefined}
            disabled={data === undefined || state === 'saving'}
          >
            {state === 'saving' ? copy.profile.saving : copy.profile.save}
          </button>
          <span
            class="profile-saved-status"
            id="profileSavedStatus"
            role="status"
            data-copy-pending="mb5-replaced"
          >
            {state === 'saved' ? copy.profile.saved : ''}
          </span>
        </div>
        {error !== null && (
          <div class="forgiving-helper" role="alert" id="profileError">
            {error}
          </div>
        )}
      </form>
    </section>
  );
}
