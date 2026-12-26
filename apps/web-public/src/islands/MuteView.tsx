import { apiPath } from '@prometheus/api-client';
import { copyString, type CopyKey } from '@prometheus/copy/strings';
import type { UiLocale } from '@prometheus/ui-tokens/primitives';
import { UI } from '../content/ui';
import { Choice, TokenAction, type TokenActionProps } from './TokenAction';

/**
 * 1-tap portal-check reminder mute (TC-19 F-32), wired to `POST /api/v1/public/reminders/mute {token, outcome}` (apps/core
 * msg/http/mute-routes.ts; `{ muted: true }`, uniform 404 for a forged/expired token, 429 when throttled). The token arrives as
 * `#m=<token>` (msg/domain/mute-token.ts). The prompt, the three answers and the confirmation are COPY-U1 `msg.portal_mute.*`, verbatim; each answer is the
 * one tap (the server mutes on the first call whatever the outcome, and applies ACCEPTED / REJECTED to the application).
 */
const OUTCOMES = [
  { outcome: 'ACCEPTED', key: 'msg.portal_mute.accepted' },
  { outcome: 'REJECTED', key: 'msg.portal_mute.rejected' },
  { outcome: 'STILL_WAITING', key: 'msg.portal_mute.just_mute' },
] as const satisfies readonly { readonly outcome: string; readonly key: CopyKey }[];

export function MuteView({
  locale,
  client,
}: { readonly locale: UiLocale } & Pick<TokenActionProps, 'client'>) {
  const ui = UI[locale].mute;
  return (
    <TokenAction
      locale={locale}
      fragmentKey="m"
      title={ui.title}
      invalidText={ui.invalid}
      incompleteText={ui.incomplete}
      done={copyString(locale, 'msg.portal_mute.confirmed')}
      perform={async (api, token, outcome) => {
        await api.post(apiPath`/api/v1/public/reminders/mute`, { token, outcome });
      }}
      choices={(send, state) => (
        <fieldset class="page-fieldset">
          <legend class="page-lead">{copyString(locale, 'msg.portal_mute.prompt')}</legend>
          <ul class="page-choices" role="list">
            {OUTCOMES.map(({ outcome, key }) => (
              <li key={outcome}>
                <Choice value={outcome} state={state} send={send}>
                  {copyString(locale, key)}
                </Choice>
              </li>
            ))}
          </ul>
        </fieldset>
      )}
      {...(client === undefined ? {} : { client })}
    />
  );
}
