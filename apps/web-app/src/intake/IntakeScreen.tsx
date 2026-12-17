import '../mockup/call.css';
import { renderCopyString } from '@prometheus/copy/strings';
import { useQuery, useQueryClient } from '@tanstack/preact-query';
import { Link } from '@tanstack/react-router';
import { Fragment } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { vendorAdapters } from '../adapters/ports';
import { siteOrigin } from '../config';
import { meQuery, profileQuery } from '../data';
import { ageOn } from '../age';
import { countryOptions } from '../gate/countries';
import { LANGUAGE_BUTTON_ORDER, locale, setLocale } from '../locale';
import { MOCKUP_CALL } from '../mockup/call-copy';
import { WORDMARK_PATH } from '../mockup/wordmark';
import { NO_ACTIVE } from '../portal/link';
import { failureText, regulated } from '../regulated';
import { applyPrivacy, trackIntakeStarted } from '../telemetry';
import * as api from './api';
import { INTAKE_COPY } from './copy';
import { createIntakeController, wrapUpAt, type IntakeController } from './controller';
import { FloatingRail, MobileRail } from './IntakeRail';
import { IntakeSummary } from './IntakeSummary';
import { isLive, orbOf, type Channel, type IntakeState } from './machine';
import { activeStage, slotLabel, type Identity } from './slots';

/**
 * The Stage 1 intake (route `/intake`, T7 M-B2): PORT of vault mockup/call.html / call.css / call.js @ 48798e0 (founder directive
 * 2026-12-14/15/16), its own markup, class names, stylesheet (mockup/call.css, `@scope (.pm-call)`) and behaviour: the obsidian live
 * studio (orb, status pill, one live caption line, capture toast, dock: mute / end; silent chat stage swapped in place; the whisper
 * footer), the 01 -> 07 rail and mobile sheet, the summary ledger, match panel and feedback footer. The conversation is the LIVE one
 * (controller.ts): the mockup's scripted questions, quick replies, timers and sample answers are not ported.
 *
 * Allowed changes, each for a hard rule (hand-back list): the pre-call state (the AI disclosure is in front of the person BEFORE any
 * session exists; the dock's accent button starts the call where the mockup's scripted "Answer" stood); microphone / refusal / in-app
 * browser banners in the mockup's webview-banner design; COPY-U1 disclosure verbatim in the whisper footer; language buttons are display
 * only; the audio-save switch picks the COPY-U1 banner the server binds, is fixed once a session exists and is not drawn for UZ
 * (no COPY-U1 source for the UZ notice); Telegram only; zero storage; inline styles as classes.
 */

const formatClock = (seconds: number): string =>
  `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;

const UZ = 'UZ';

/** R4b M-17: the screen-reader status: start, connection changes, end, errors and mute; never the speaking / listening flips. */
function announcement(state: IntakeState): string {
  const intake = INTAKE_COPY[locale.value].status;
  if (state.channel === 'chat' || !isLive(state)) return statusText(state);
  return state.muted ? MOCKUP_CALL[locale.value]['live.statusMuted'] : intake.live;
}

function statusText(state: IntakeState): string {
  const copy = MOCKUP_CALL[locale.value];
  const intake = INTAKE_COPY[locale.value].status;
  if (state.channel === 'chat') return intake.chat;
  switch (state.phase) {
    case 'idle':
      return intake.idle;
    case 'mic':
      return intake.mic;
    case 'starting':
      return intake.starting;
    case 'connecting':
      return intake.connecting;
    case 'reconnecting':
      return intake.reconnecting;
    case 'error':
    case 'mic_blocked':
      return intake.error;
    case 'ended':
      return intake.ended;
    default: {
      const orb = orbOf(state);
      return orb === 'ai-speaking'
        ? copy['live.statusSpeaking']
        : orb === 'listening'
          ? copy['live.statusListening']
          : orb === 'processing'
            ? copy['live.statusProcessing']
            : copy['live.statusMuted'];
    }
  }
}

/** `voice: false` (ADR-S-T8-04: voice is off in this deployment): Stage 1 is the silent chat, and the call is never offered. */
export function IntakeScreen(props: { readonly channel: Channel; readonly voice: boolean }) {
  const shown = locale.value;
  const copy = MOCKUP_CALL[shown];
  const intake = INTAKE_COPY[shown];
  const queryClient = useQueryClient();
  const profile = useQuery(profileQuery());
  const me = useQuery(meQuery());
  const vendorHost = useRef<HTMLDivElement>(null);
  const chatInput = useRef<HTMLInputElement>(null);
  const transcript = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState('');
  const [inApp] = useState(() => api.inAppBrowser());
  const [linkCopied, setLinkCopied] = useState(false);

  const meData = me.data;
  useEffect(() => {
    if (meData !== undefined) applyPrivacy(meData);
  }, [meData]);

  const firstName = profile.data?.full_name_latin?.trim().split(/\s+/)[0] ?? '';
  const firstNameRef = useRef(firstName);
  firstNameRef.current = firstName;

  const controller: IntakeController = useMemo(
    () =>
      createIntakeController(
        {
          api,
          vendors: vendorAdapters,
          microphone: api.microphoneAccess,
          locale: () => locale.value,
          greeting: () =>
            renderCopyString(
              locale.value,
              'intake.voice.opening_line',
              { first_name: firstNameRef.current },
              { escape: 'none' },
            ),
          captchaHost: () => vendorHost.current ?? document.body,
          // `intake_started` once per session, after the account's own privacy choice (GET /me) is applied: mode only, never text
          track: (mode) => {
            void queryClient
              .fetchQuery(meQuery())
              .then(applyPrivacy)
              .then(
                () => trackIntakeStarted(mode),
                () => undefined,
              );
          },
          label: (key) => slotLabel(locale.value, key),
        },
        props.voice ? props.channel : 'chat',
        !props.voice,
      ),
    // one controller per mounted screen (the conversation lives as long as the page)
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  useEffect(() => () => controller.dispose(), [controller]);

  const state = controller.state.value;
  const slots = controller.slots.value;
  const edited = controller.edited.value;
  const p = profile.data;
  const identity: Identity | null =
    p === undefined
      ? null
      : {
          name: p.full_name_latin ?? '',
          dob: p.dob ?? '',
          country:
            countryOptions(shown).find(([code]) => code === p.citizenship_country)?.[1] ??
            p.citizenship_country ??
            '',
          channel: p.preferred_channel,
        };
  const age = p?.dob == null ? null : ageOn(p.dob);
  const minor = age !== null && age < 18;
  const uzbek = p?.citizenship_country === UZ || p?.residence_country === UZ;
  // R4b M-12: the residency reaches the controller once the profile has loaded (an effect, never state set during render)
  const residency = p === undefined ? null : uzbek ? 'uz' : 'other';
  useEffect(() => {
    if (residency !== null) controller.setResidency(residency);
  }, [controller, residency]);
  const summary = state.phase === 'review' || state.phase === 'completing' || state.phase === 'completed';
  const voice = state.channel === 'voice';
  const live = isLive(state);
  const running = voice && (state.phase === 'connecting' || live);
  const stage = summary ? 7 : activeStage(slots);
  const problem = state.problem === null ? null : failureText(state.problem);
  // R4b M-12: the controller's one decision; `startVoice` binds the same key's hash
  const disclosureKey = controller.disclosureKey.value;
  // R4b N-J: once a session exists its disclosure was bound in one language; the buttons stay as display only
  const languageLocked = state.sessionId !== null;
  const chatBusy = state.phase === 'starting' || state.phase === 'thinking';
  const canStart =
    voice && (state.phase === 'idle' || state.phase === 'error') && !state.voiceBlocked && p !== undefined;

  // the transcript follows the newest message (mockup: scrollTop = scrollHeight)
  useEffect(() => {
    const log = transcript.current;
    if (log !== null) log.scrollTop = log.scrollHeight;
  }, [state.messages.length, state.channel]);
  // switching to chat puts the caret in the composer (mockup topbarModeToggle)
  useEffect(() => {
    if (state.channel === 'chat' && !summary) chatInput.current?.focus();
  }, [state.channel, summary]);

  const send = (event: Event): void => {
    event.preventDefault();
    const text = draft.trim();
    if (text === '' || chatBusy) return;
    setDraft('');
    void controller.sendChat(text);
  };

  const elapsed = controller.elapsed.value;
  // the cap the server minted for this call (480 / 435 / 465 s); before a session the timer shows no limit
  const maxDuration = controller.maxDuration.value;
  const wrapUp = elapsed >= wrapUpAt(maxDuration);
  const slotProblem = controller.slotProblem.value;

  return (
    <div
      class="pm-call"
      data-phase={summary ? 'summary' : 'live'}
      data-channel={state.channel}
      data-step={String(stage)}
    >
      <a
        class="skip-link"
        href="#workspaceMain"
        onClick={(event) => {
          event.preventDefault();
          document.getElementById('workspaceMain')?.focus();
        }}
      >
        {copy.skip}
      </a>

      <header class="call-topbar" id="callTopbar">
        <div class="topbar-left">
          <a href={`${siteOrigin()}/${shown}/`} class="brand-wordmark" aria-label="Prometheus">
            <svg
              class="wordmark-svg"
              xmlns="http://www.w3.org/2000/svg"
              viewBox="0 0 263 56"
              fill="none"
              aria-hidden="true"
            >
              <path class="wordmark-letters" d={WORDMARK_PATH} />
              <circle class="wordmark-dot" cx="252.93" cy="37.9" r="4.1" />
            </svg>
          </a>
        </div>
        <div class="topbar-right">
          <div class="topbar-live-controls" id="topbarLiveControls">
            {voice && (
              <span class={`topbar-timer${wrapUp ? ' is-warn' : ''}`} aria-live="off">
                {formatClock(elapsed)}
                {maxDuration !== null && ` / ${formatClock(maxDuration)}`}
              </span>
            )}
            {!(voice ? false : state.voiceBlocked) && (
              <button
                type="button"
                class="topbar-mode-btn"
                id="topbarModeToggle"
                disabled={['mic', 'starting', 'thinking', 'connecting'].includes(state.phase)}
                onClick={() => void controller.switchChannel()}
              >
                <span>{voice ? copy['topbar.toChat'] : copy['topbar.toVoice']}</span>
                <span aria-hidden="true">↗</span>
              </button>
            )}
          </div>
          <div class="lang-switch" role="group" aria-label={intake.aria.language}>
            {LANGUAGE_BUTTON_ORDER.map((lang, i) => (
              <Fragment key={lang}>
                {i > 0 && (
                  <span class="lang-sep" aria-hidden="true">
                    |
                  </span>
                )}
                <button
                  type="button"
                  class={`lang-btn${lang === shown ? ' is-active' : ''}`}
                  lang={lang}
                  aria-pressed={lang === shown}
                  disabled={languageLocked && lang !== shown}
                  onClick={() => setLocale(lang)}
                >
                  {lang.toUpperCase()}
                </button>
              </Fragment>
            ))}
          </div>
          <Link
            to="/"
            className="topbar-back-link"
            activeProps={NO_ACTIVE}
            onClick={(event: MouseEvent) => {
              // R4b N-L: leaving ends a running voice call (the one free call): the person confirms first
              if (running && !window.confirm(intake.leaveCallConfirm)) event.preventDefault();
            }}
          >
            <span aria-hidden="true">←</span>
            <span>{copy['topbar.back']}</span>
          </Link>
        </div>
      </header>

      <MobileRail
        locale={shown}
        label={intake.aria.rail}
        slots={slots}
        edited={edited}
        identity={identity}
        active={stage}
        editable={state.sessionId !== null && !summary}
        onPatch={controller.patch}
      />
      <FloatingRail
        locale={shown}
        label={intake.aria.rail}
        slots={slots}
        edited={edited}
        identity={identity}
        active={stage}
        editable={state.sessionId !== null && !summary}
        onPatch={controller.patch}
      />

      <main class="call-workspace" id="workspaceMain" tabIndex={-1}>
        {!summary && (
          <section class="phase-panel phase-live" id="phaseLive" aria-label={intake.aria.live}>
            <div class="live-studio-backdrop" aria-hidden="true" />
            <div class="live-container">
              {inApp && voice && !running && (
                <div class="webview-banner-dark" role="status">
                  <div class="webview-copy">
                    <strong class="webview-title">{copy['live.webviewTitle']}</strong>
                    <p class="webview-desc">{copy['live.webviewDesc']}</p>
                  </div>
                  <div class="webview-actions">
                    <button
                      type="button"
                      class="btn-bone-sm"
                      onClick={() => {
                        void navigator.clipboard?.writeText(location.href).then(() => setLinkCopied(true));
                      }}
                    >
                      <span>{linkCopied ? copy['live.webviewCopied'] : copy['live.webviewOpen']}</span>
                      {!linkCopied && <span aria-hidden="true">↗</span>}
                    </button>
                    <button
                      type="button"
                      class="btn-dark-ghost-sm"
                      onClick={() => void controller.switchChannel()}
                    >
                      {copy['live.webviewChat']}
                    </button>
                  </div>
                </div>
              )}

              {(state.phase === 'mic_blocked' || problem !== null) && (
                <div class="webview-banner-dark" role="alert">
                  <div class="webview-copy">
                    <strong class="webview-title">
                      {state.phase === 'mic_blocked' ? intake.status.error : problem?.title}
                    </strong>
                    <p class="webview-desc">
                      {state.phase === 'mic_blocked' ? intake.micBlocked : problem?.body}
                    </p>
                  </div>
                  <div class="webview-actions">
                    {voice && state.phase === 'error' && !state.voiceBlocked && (
                      <button type="button" class="btn-bone-sm" onClick={() => void controller.start()}>
                        <span>{intake.retry}</span>
                      </button>
                    )}
                    {voice && (state.voiceBlocked || state.phase === 'mic_blocked') ? (
                      <button
                        type="button"
                        class="btn-bone-sm"
                        onClick={() => void controller.switchChannel()}
                      >
                        <span>{copy['live.webviewChat']}</span>
                      </button>
                    ) : !voice ? (
                      <button type="button" class="btn-dark-ghost-sm" onClick={() => controller.dismiss()}>
                        {intake.retry}
                      </button>
                    ) : null}
                  </div>
                </div>
              )}

              {voice && running && wrapUp && (
                <div class="live-timer-banner" role="status">
                  {copy['live.warnWrapUp']}
                </div>
              )}

              <div class="voice-stage" id="voiceView" hidden={!voice}>
                <div class="live-status-pill" id="liveStatusPill">
                  <span
                    class={`live-pulse-dot${orbOf(state) === 'listening' ? ' is-listening' : orbOf(state) === 'muted' ? ' is-muted' : ''}`}
                    aria-hidden="true"
                  />
                  {/* R4b M-17: the pill's text follows every orb flip visually; a screen reader hears phase changes only */}
                  <span aria-hidden="true">{statusText(state)}</span>
                  <span class="sr-only" role="status">
                    {announcement(state)}
                  </span>
                </div>
                <div class="orb-arena">
                  <div class="voice-orb-wrap" data-orb-state={orbOf(state)} aria-hidden="true">
                    <div class="orb-backlight" />
                    <div class="orb-ring orb-ring-outer" />
                    <div class="orb-ring orb-ring-inner" />
                    <div class="orb-core">
                      <div class="orb-eq">
                        <span class="eq-bar" />
                        <span class="eq-bar" />
                        <span class="eq-bar" />
                        <span class="eq-bar" />
                        <span class="eq-bar" />
                      </div>
                    </div>
                  </div>
                </div>
                {/* R4b M-17: captions are visual (the agent is heard already); only the capture toast is announced */}
                <div class="captions-stage" aria-live="off">
                  <div class={`caption-speaker${state.caption?.speaker === 'student' ? ' is-student' : ''}`}>
                    {state.caption?.speaker === 'student' ? copy['live.speakerYou'] : copy['live.speakerAi']}
                  </div>
                  <p class="caption-current">{state.caption?.text ?? ''}</p>
                  <div class="capture-toast-slot" aria-live="polite">
                    <div class="capture-toast" hidden={controller.toast.value === null}>
                      {controller.toast.value === null
                        ? ''
                        : `✓ ${copy['live.savedPrefix']} ${controller.toast.value}`}
                    </div>
                  </div>
                </div>
                {/* the mockup's quick-speak suggestions are its script: the live agent offers none (slot kept, 0 CLS) */}
                <div class="quick-speak-slot" />
                <div class="silence-hint-slot">
                  <p class="silence-hint" hidden={!controller.silent.value}>
                    {intake.silenceHint}
                  </p>
                </div>
                <div class="voice-dock" id="voiceDock" role="group" aria-label={intake.aria.controls}>
                  <button
                    type="button"
                    class="dock-btn"
                    aria-pressed={state.muted}
                    disabled={!live}
                    onClick={() => controller.toggleMute()}
                  >
                    {state.muted ? (
                      <svg
                        class="dock-ico"
                        viewBox="0 0 20 20"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.6"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        aria-hidden="true"
                      >
                        <path d="M3 3l14 14" />
                        <path d="M7.5 4.2A3 3 0 0 1 13 5.5v4.3" />
                        <path d="M7 7v2.5a3 3 0 0 0 4.6 2.5" />
                        <path d="M4.5 9.5a5.5 5.5 0 0 0 8.6 4.5" />
                        <path d="M10 15v2.8M7.2 17.8h5.6" />
                      </svg>
                    ) : (
                      <svg
                        class="dock-ico"
                        viewBox="0 0 20 20"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.6"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        aria-hidden="true"
                      >
                        <rect x="7" y="2.5" width="6" height="9.5" rx="3" />
                        <path d="M4.5 9.5a5.5 5.5 0 0 0 11 0" />
                        <path d="M10 15v2.8M7.2 17.8h5.6" />
                      </svg>
                    )}
                    <span>{state.muted ? copy['live.unmute'] : copy['live.mute']}</span>
                  </button>
                  {!running && (
                    <button
                      type="button"
                      class="dock-btn dock-btn-accent"
                      disabled={!canStart}
                      aria-busy={['mic', 'starting'].includes(state.phase) ? true : undefined}
                      onClick={() => void controller.start()}
                    >
                      <span>{state.phase === 'error' ? intake.retry : intake.start}</span>
                      <span aria-hidden="true">→</span>
                    </button>
                  )}
                  <button
                    type="button"
                    class="dock-btn dock-btn-end"
                    disabled={!running}
                    onClick={() => void controller.end()}
                  >
                    <span>{copy['live.endCall']}</span>
                  </button>
                </div>
              </div>

              <div class="chat-stage" id="chatView" hidden={voice}>
                <div
                  class="chat-transcript"
                  ref={transcript}
                  role="log"
                  // a11y: a scrollable log is reachable by keyboard (WCAG 2.1.1; axe scrollable-region-focusable)
                  tabIndex={0}
                  // R4b M-17: the transcript also collects the voice call's lines; it speaks only in chat mode
                  aria-live={voice ? 'off' : 'polite'}
                  aria-label={intake.aria.transcript}
                  aria-busy={state.phase === 'thinking' ? true : undefined}
                >
                  {state.messages.map((message, i) => (
                    <div key={i} class={`chat-msg ${message.sender === 'agent' ? 'is-agent' : 'is-student'}`}>
                      {message.sender === 'agent' && <span class="chat-msg-sender">prometheus.</span>}
                      {message.withheld === true ? (
                        <div class="chat-bubble" data-copy-pending="intake-reply-withheld">
                          {intake.replyWithheld}
                        </div>
                      ) : (
                        <div class="chat-bubble">{message.text}</div>
                      )}
                      {message.captured !== undefined && message.captured.length > 0 && (
                        <span class="chat-capture-chip">
                          ✓ {copy['live.savedPrefix']} {message.captured.join(' · ')}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
                <div class="chat-quick-bar" />
                <form class="chat-composer" onSubmit={send}>
                  <label class="sr-only" for="chatInput">
                    {copy['live.chatInputLabel']}
                  </label>
                  <input
                    ref={chatInput}
                    type="text"
                    class="chat-input"
                    id="chatInput"
                    autoComplete="off"
                    maxLength={2000}
                    placeholder={intake.chatPlaceholder}
                    value={draft}
                    disabled={state.phase === 'ended'}
                    onInput={(e) => setDraft(e.currentTarget.value)}
                  />
                  <button
                    type="submit"
                    class="chat-send-btn"
                    disabled={chatBusy || draft.trim() === ''}
                    aria-busy={chatBusy ? true : undefined}
                  >
                    {copy['live.send']}
                  </button>
                </form>
                <div class="chat-footer-bar">
                  <button
                    type="button"
                    class="dock-btn dock-btn-end"
                    disabled={state.sessionId === null || state.sessionChannel !== 'chat' || chatBusy}
                    onClick={() => void controller.end()}
                  >
                    {copy['live.endCallFull']}
                  </button>
                </div>
              </div>

              <div class="intake-vendor-host" ref={vendorHost} />

              <div class="live-meta-whisper" id="liveMetaWhisper">
                <span class="meta-art50">{regulated(disclosureKey)}</span>
                {voice && controller.audioChoice.value && (
                  <>
                    <span class="meta-sep" aria-hidden="true">
                      ·
                    </span>
                    <div class="meta-audio-toggle">
                      <span class="meta-audio-label" id="storeAudioLabel">
                        {copy['live.audioSaveLabel']}
                      </span>
                      <span class="meta-audio-state">
                        {controller.storeAudio.value ? copy['live.onShort'] : copy['live.offShort']}
                      </span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={controller.storeAudio.value}
                        aria-labelledby="storeAudioLabel"
                        class="dark-switch"
                        disabled={state.sessionId !== null || state.phase !== 'idle'}
                        onClick={() => controller.setStoreAudio(!controller.storeAudio.value)}
                      >
                        <span class="dark-switch-thumb" aria-hidden="true" />
                      </button>
                    </div>
                  </>
                )}
              </div>
            </div>
          </section>
        )}

        {summary && (
          <IntakeSummary
            locale={shown}
            slots={slots}
            edited={edited}
            identity={identity}
            minor={minor}
            minorNotice={regulated('auth.signup.minor_notice')}
            reading={controller.reading.value}
            phase={state.phase}
            canResume={state.sessionChannel === 'chat'}
            problem={problem}
            slotProblem={
              slotProblem === null ? null : { key: slotProblem.key, text: failureText(slotProblem.problem) }
            }
            matches={controller.matches.value}
            sessionId={state.sessionId}
            onPatch={controller.patch}
            onConfirm={() => void controller.complete()}
            onResume={() => controller.resume()}
          />
        )}
      </main>
    </div>
  );
}
