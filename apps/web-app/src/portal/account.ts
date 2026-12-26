import { apiPath, failureView } from '@prometheus/api-client';
import type { Art9WithdrawResponse, MeView } from '@prometheus/contracts';
import type { QueryClient } from '@tanstack/preact-query';
import { failureText } from '../regulated';
import { applicationsKey, meQuery, profileQuery, sessionsQuery } from '../data';
import { t } from '../i18n';
import { setLocale, type Locale } from '../locale';
import { sessionEpoch, stillCurrent } from '../forget';
import { session } from '../session/app-session';
import { applyPrivacy } from '../telemetry';
import { flash, showToast } from '../toast';

/**
 * The account actions of the portal shell and Settings. Each one goes to its route, then puts the server's answer (never a guess) into
 * the TanStack cache; a failure is shown through the problem presenter (toast) and leaves the cached state as it was.
 */

function report(failure: unknown): void {
  const text = failureText(failureView(failure));
  if (text !== null) showToast(`${text.title}. ${text.body}`);
}

/** Display language and the account's `preferred_language` (`PUT /profile`): the rail switch and the Settings row are the same act. */
export async function changeLanguage(queryClient: QueryClient, next: Locale): Promise<void> {
  setLocale(next);
  const epoch = sessionEpoch();
  try {
    const profile = await session.api.put(apiPath`/api/v1/profile`, { preferred_language: next });
    if (!stillCurrent(epoch)) return; // M-B5 H-7: never another account's profile in the cache
    queryClient.setQueryData(profileQuery().queryKey, profile as never);
    showToast(t.value.settings.saved);
  } catch (failure) {
    if (stillCurrent(epoch)) report(failure);
  }
}

/** The analytics switch (`PATCH /me/privacy`, GDPR Art. 21): the stored flag is negative (`analytics_opt_out`), the switch shows it on. */
export async function setAnalytics(queryClient: QueryClient, on: boolean): Promise<void> {
  // R4a c2 N-F: the answer belongs to the account that asked; applyPrivacy ignores it if another account is signed in by then
  const sender = session.account.value?.applicantId ?? '';
  try {
    const answer = await session.api.patch<{ analytics_opt_out: boolean }>(apiPath`/api/v1/me/privacy`, {
      analytics_opt_out: !on,
    });
    applyPrivacy({ applicant_id: sender, analytics_opt_out: answer.analytics_opt_out });
    if (session.account.value?.applicantId !== sender) return;
    queryClient.setQueryData<MeView>(meQuery().queryKey, (me) =>
      me === undefined ? me : { ...me, analytics_opt_out: answer.analytics_opt_out },
    );
    showToast(t.value.settings.saved);
  } catch (failure) {
    report(failure);
  }
}

/**
 * `POST /me/consents/art9-health/withdraw` with `{}`: every health document of the student, erased at once. Idempotent. The number of
 * documents addressed (0: there was none), or null when the request failed.
 */
export async function withdrawArt9(queryClient: QueryClient): Promise<number | null> {
  const epoch = sessionEpoch();
  try {
    const answer = await session.api.post<Art9WithdrawResponse>(
      apiPath`/api/v1/me/consents/art9-health/withdraw`,
      {},
    );
    if (!stillCurrent(epoch)) return null;
    await queryClient.invalidateQueries({ queryKey: applicationsKey() });
    return answer.withdrawn_count;
  } catch (failure) {
    if (stillCurrent(epoch)) report(failure);
    return null;
  }
}

/** `POST /account/delete-cancel` (U-T4-1): one tap withdraws a paused deletion; safe to repeat (Idempotency-Key). */
export async function cancelDeletion(queryClient: QueryClient): Promise<void> {
  try {
    await session.api.post(apiPath`/api/v1/account/delete-cancel`, undefined, {
      idempotencyKey: crypto.randomUUID(),
    });
    await queryClient.invalidateQueries({ queryKey: meQuery().queryKey });
    showToast(t.value.settings.deletionCancelled);
  } catch (failure) {
    report(failure);
  }
}

/**
 * `DELETE /account` (U-2). 204: the account is erased, the session is gone (the server cleared the cookie): every tab signs out and the
 * sign-in card says so once. 409 ACCOUNT_DELETE_PAYMENT_IN_FLIGHT: nothing was deleted; the request may now be paused (the banner
 * appears from `GET /me`), and the reason is returned for the screen to show verbatim (COPY-U1 via the problem presenter).
 */
export async function deleteAccount(
  queryClient: QueryClient,
): Promise<{ readonly title: string; readonly body: string } | null> {
  try {
    // DeleteAccountRequest: the body must say `confirm: true` (the server refuses a bare DELETE)
    await session.api.request('DELETE', apiPath`/api/v1/account`, { confirm: true });
    return null;
  } catch (failure) {
    await queryClient.invalidateQueries({ queryKey: meQuery().queryKey });
    return failureText(failureView(failure)) ?? { title: '', body: '' };
  }
}

export function erased(queryClient: QueryClient): void {
  flash.value = t.value.settings.deleted;
  queryClient.clear();
  session.forget();
}

/** Signs one device out (`DELETE /auth/sessions/:id`); this device is a full logout. */
export async function revokeSession(queryClient: QueryClient, id: string, current: boolean): Promise<void> {
  try {
    if (current) {
      await session.logout();
      queryClient.clear();
      return;
    }
    await session.api.delete(apiPath`/api/v1/auth/sessions/${id}`);
    await queryClient.invalidateQueries({ queryKey: sessionsQuery().queryKey });
  } catch (failure) {
    report(failure);
  }
}
