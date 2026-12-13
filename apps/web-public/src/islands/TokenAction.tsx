import { ApiProblemError, createApiClient, failureView, type ApiClient } from '@prometheus/api-client';
import { Button, InlineStatus, type UiLocale } from '@prometheus/ui-tokens/primitives';
import { problemMessage } from '@prometheus/ui-tokens/problem';
import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { takeFragmentToken } from './fragment-token';
import styles from './token-action.module.css';

/**
 * The shared state machine of the two 1-tap mailbox views (unsubscribe, reminder mute): read the fragment token, wait for the person's
 * tap (a mail scanner that runs scripts never taps, so it never acts), POST once, then show the outcome. A 404 is the server's uniform
 * answer for a forged, expired or unknown token; every other failure is the shared RFC 9457 presenter's localized message with a retry.
 * No storage, no telemetry, no navigation: the token never leaves this closure except in the one same-origin POST body or path.
 */
export type ActionState =
  /** Server render and the first client render: no action is offered until the token has been read (no dead pre-hydration taps). */
  | { readonly kind: 'reading' }
  | { readonly kind: 'ready' }
  | { readonly kind: 'sending'; readonly choice: string }
  | { readonly kind: 'done' }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'incomplete' }
  | { readonly kind: 'failed'; readonly title: string; readonly body: string; readonly retry: boolean };

export interface TokenActionProps {
  readonly locale: UiLocale;
  readonly fragmentKey: 'u' | 'm';
  readonly title: string;
  readonly invalidText: string;
  readonly incompleteText: string;
  /** Renders the choices; `send(choice)` posts. */
  readonly choices: (send: (choice: string) => void, state: ActionState) => ComponentChildren;
  readonly perform: (client: ApiClient, token: string, choice: string) => Promise<void>;
  readonly done: ComponentChildren;
  /** Test seam (happy-dom has no page origin): defaults to a same-origin client. */
  readonly client?: ApiClient;
}

export function TokenAction(props: TokenActionProps) {
  const { locale, fragmentKey, title, invalidText, incompleteText, choices, perform, done } = props;
  const token = useRef<string | null>(null);
  const [state, setState] = useState<ActionState>({ kind: 'reading' });
  const outcome = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const read = takeFragmentToken(fragmentKey);
    if (read.kind === 'token') {
      token.current = read.token;
      setState({ kind: 'ready' });
    } else setState({ kind: read.kind === 'missing' ? 'incomplete' : 'invalid' });
  }, [fragmentKey]);

  // move focus to the outcome so a keyboard or screen-reader user lands on what happened
  useEffect(() => {
    if (state.kind === 'done' || state.kind === 'failed' || state.kind === 'invalid')
      outcome.current?.focus();
  }, [state.kind]);

  const send = (choice: string): void => {
    const value = token.current;
    if (value === null || state.kind === 'sending') return;
    setState({ kind: 'sending', choice });
    const client = props.client ?? createApiClient();
    perform(client, value, choice).then(
      () => {
        token.current = null;
        setState({ kind: 'done' });
      },
      (error: unknown) => {
        if (error instanceof ApiProblemError && error.problem.status === 404) {
          token.current = null;
          setState({ kind: 'invalid' });
          return;
        }
        const message = problemMessage(failureView(error), locale);
        setState({
          kind: 'failed',
          title: message?.title ?? '',
          body: message?.body ?? '',
          retry: message?.action !== 'none',
        });
      },
    );
  };

  return (
    <div class={styles.view}>
      <h1 class={styles.title}>{title}</h1>
      <div ref={outcome} tabIndex={-1} class={styles.outcome}>
        {state.kind === 'done' && <InlineStatus tone="success">{done}</InlineStatus>}
        {state.kind === 'invalid' && <InlineStatus tone="error">{invalidText}</InlineStatus>}
        {state.kind === 'incomplete' && <InlineStatus tone="warning">{incompleteText}</InlineStatus>}
        {state.kind === 'failed' && (
          <InlineStatus tone="error" title={state.title}>
            {state.body}
          </InlineStatus>
        )}
      </div>
      {(state.kind === 'ready' || state.kind === 'sending' || state.kind === 'failed') &&
        choices(send, state)}
    </div>
  );
}

/** One choice button: `quiet` look, busy while its own request is in flight (never Ember: a consent surface, ENG-T7 1.1). */
export function Choice(props: {
  readonly value: string;
  readonly state: ActionState;
  readonly send: (choice: string) => void;
  readonly children: ComponentChildren;
}) {
  const busy = props.state.kind === 'sending' && props.state.choice === props.value;
  return (
    <Button
      variant="neutral"
      block
      loading={busy}
      aria-disabled={props.state.kind === 'sending' ? true : undefined}
      onClick={() => props.send(props.value)}
    >
      {props.children}
    </Button>
  );
}
