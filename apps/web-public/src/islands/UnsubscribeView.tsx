import { apiPath } from '@prometheus/api-client';
import { copyString } from '@prometheus/copy/strings';
import type { UiLocale } from '@prometheus/ui-tokens/primitives';
import { UI } from '../content/ui';
import { Choice, TokenAction, type TokenActionProps } from './TokenAction';
import styles from './token-action.module.css';

/**
 * 1-tap e-mail unsubscribe (TC-19 F-19), wired to `POST /api/v1/public/unsubscribe/:token` (apps/core msg/http/routes.ts; RFC 8058
 * one-click; `{ unsubscribed: true }`, uniform 404 for a bad token). The token arrives as `#u=<token>`. The confirmation is COPY-U1
 * `msg.marketing_unsubscribed`, verbatim.
 */
export function UnsubscribeView({
  locale,
  client,
}: { readonly locale: UiLocale } & Pick<TokenActionProps, 'client'>) {
  const ui = UI[locale].unsubscribe;
  return (
    <TokenAction
      locale={locale}
      fragmentKey="u"
      title={ui.title}
      invalidText={ui.invalid}
      incompleteText={ui.incomplete}
      done={copyString(locale, 'msg.marketing_unsubscribed')}
      perform={async (api, token) => {
        await api.post(apiPath`/api/v1/public/unsubscribe/${token}`);
      }}
      choices={(send, state) => (
        <ul class={styles.choices} role="list">
          <li>
            <Choice value="unsubscribe" state={state} send={send}>
              {ui.action}
            </Choice>
          </li>
        </ul>
      )}
      {...(client === undefined ? {} : { client })}
    />
  );
}
