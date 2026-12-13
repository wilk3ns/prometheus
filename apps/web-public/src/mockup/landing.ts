/**
 * The landing's behaviour, ported from the founder's mockup (vault mockup/app.js @ 48798e0): the dual-state card swap, the mobile drawer,
 * the staggered university-logo rotation, the scripted hero chat, the How-it-works tabs/accordion with its sliding rail and cursor
 * spotlight, and the scroll-dealt pricing deck. Timings, class names and order of operations are the mockup's. PORT changes:
 *   - no in-page language toggle or preview modal: languages are links to /{locale}/ and every CTA links into app. (routing.ts);
 *   - the text of both dual states and of the three chat flows comes from data attributes the page renders per locale;
 *   - the drawer keeps focus inside while open and returns it to the menu button (a11y), Escape still closes it;
 *   - the endless loops (logo rotation, hero chat) pause while the strip/hero is off-screen or the tab is hidden; under
 *     prefers-reduced-motion they never start (the mockup's calm variant: static first state, dealt deck).
 * Nothing is stored anywhere (zero client storage, U-1).
 */

const prefersReduced = (): boolean => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const byId = <T extends HTMLElement>(id: string): T | null => document.getElementById(id) as T | null;

/** Runs `onChange(visible)` as `element` enters and leaves the viewport. */
function whileVisible(element: Element, onChange: (visible: boolean) => void): void {
  new IntersectionObserver((entries) => {
    for (const entry of entries) onChange(entry.isIntersecting);
  }).observe(element);
}

/* BAND 2 — DUAL-STATE SPLIT */
function initDualState(): void {
  const card = byId('dualMatchCard');
  const logo = byId<HTMLImageElement>('matchUniLogo');
  const pills = [...document.querySelectorAll<HTMLButtonElement>('[data-dual-state]')];
  let state = 'exploring';

  const write = (): void => {
    for (const el of document.querySelectorAll<HTMLElement>('[data-dual-field]')) {
      const value = el.dataset[state];
      if (value !== undefined) el.textContent = value;
    }
    if (logo !== null) {
      const src = logo.dataset[`${state}Src`];
      const alt = logo.dataset[`${state}Alt`];
      if (src !== undefined) logo.src = src;
      if (alt !== undefined) logo.alt = alt;
      logo.classList.toggle('is-seal', logo.dataset[`${state}Seal`] === 'true');
    }
  };

  const render = (animate: boolean): void => {
    for (const pill of pills) {
      const active = pill.dataset['dualState'] === state;
      pill.classList.toggle('is-active', active);
      pill.setAttribute('aria-selected', String(active));
    }
    if (animate && card !== null) {
      card.classList.add('is-swapping');
      window.setTimeout(() => {
        write();
        card.classList.remove('is-swapping');
      }, 140);
    } else write();
  };

  for (const pill of pills)
    pill.addEventListener('click', () => {
      const next = pill.dataset['dualState'];
      if (next === undefined || next === state) return;
      state = next;
      render(true);
    });
}

/* MOBILE DRAWER */
function initDrawer(): void {
  const drawer = byId('mobileDrawer');
  const open = byId<HTMLButtonElement>('mobileMenuOpen');
  const close = byId<HTMLButtonElement>('mobileMenuClose');
  if (drawer === null || open === null || close === null) return;

  const focusables = (): HTMLElement[] => [
    ...drawer.querySelectorAll<HTMLElement>('a[href], button:not([disabled])'),
  ];

  const openDrawer = (): void => {
    drawer.hidden = false;
    open.setAttribute('aria-expanded', 'true');
    document.body.style.overflow = 'hidden';
    close.focus();
  };
  const closeDrawer = (restoreFocus: boolean): void => {
    if (drawer.hidden) return;
    drawer.hidden = true;
    open.setAttribute('aria-expanded', 'false');
    document.body.style.overflow = '';
    if (restoreFocus) open.focus();
  };

  open.addEventListener('click', openDrawer);
  close.addEventListener('click', () => closeDrawer(true));
  drawer.addEventListener('click', (event) => {
    if (event.target === drawer) closeDrawer(true);
  });
  for (const link of drawer.querySelectorAll('.drawer-link'))
    link.addEventListener('click', () => closeDrawer(false));

  document.addEventListener('keydown', (event) => {
    if (drawer.hidden) return;
    if (event.key === 'Escape') {
      closeDrawer(true);
      return;
    }
    if (event.key !== 'Tab') return;
    const items = focusables();
    const first = items[0];
    const last = items[items.length - 1];
    if (first === undefined || last === undefined) return;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });
}

/* ROLEO-STYLE STAGGERED UNIVERSITY LOGO ROTATION (18 logos across 6 slots) */
function initUniversityLogoRotation(): void {
  const grid = byId('uniLogoGrid');
  if (grid === null || prefersReduced()) return;
  const slots = [...grid.querySelectorAll('.uni-slot')];
  if (slots.length === 0) return;

  // Non-adjacent organic swap sequence matching Roleo's subtle single-slot cadence
  const swapOrder = [0, 3, 1, 4, 2, 5];
  const slotIndices = slots.map(() => 0);
  let step = 0;
  let paused = false;
  let onScreen = true;

  grid.addEventListener('mouseenter', () => {
    paused = true;
  });
  grid.addEventListener('mouseleave', () => {
    paused = false;
  });
  whileVisible(grid, (visible) => {
    onScreen = visible;
  });

  window.setInterval(() => {
    if (paused || !onScreen || document.hidden) return;
    const slotPos = swapOrder[step % swapOrder.length] ?? 0;
    step += 1;
    const slot = slots[slotPos];
    if (slot === undefined) return;
    const slides = [...slot.querySelectorAll('.uni-slide')];
    if (slides.length < 2) return;

    const currentIdx = slotIndices[slotPos] ?? 0;
    const nextIdx = (currentIdx + 1) % slides.length;
    slotIndices[slotPos] = nextIdx;
    const outgoing = slides[currentIdx];
    const incoming = slides[nextIdx];
    if (outgoing === undefined || incoming === undefined) return;

    outgoing.classList.remove('is-active');
    outgoing.classList.add('is-exiting');
    incoming.classList.remove('is-exiting');
    incoming.classList.add('is-active');
    window.setTimeout(() => {
      outgoing.classList.remove('is-exiting');
    }, 600);
  }, 2100);
}

/* ROLEO-STYLE LIVE ANIMATED HERO CHAT BUBBLES */
function initHeroLiveChat(): void {
  const stack = byId('heroChatStack');
  const typing = byId('heroTypingBubble');
  const agent = byId('heroAgentBubble');
  const user = byId('heroUserBubble');
  const agentText = byId('heroBubbleAgentText');
  const userText = byId('heroBubbleUserText');
  if (
    stack === null ||
    typing === null ||
    agent === null ||
    user === null ||
    agentText === null ||
    userText === null
  )
    return;

  const flowCount = Object.keys(agentText.dataset).filter((key) => key.startsWith('flow')).length;
  const setTexts = (idx: number): void => {
    const key = `flow${String(idx % Math.max(flowCount, 1))}`;
    agentText.textContent = agentText.dataset[key] ?? agentText.textContent;
    userText.textContent = userText.dataset[key] ?? userText.textContent;
  };

  if (prefersReduced()) {
    setTexts(0);
    typing.classList.remove('is-visible');
    agent.classList.add('is-visible');
    user.classList.add('is-visible');
    return;
  }

  let idx = 0;
  let timers: number[] = [];
  let running = false;
  const clear = (): void => {
    for (const id of timers) window.clearTimeout(id);
    timers = [];
  };

  // Show typing briefly, then smoothly pop in the agent + student reply; next flow after 7 s
  const runCycle = (): void => {
    clear();
    setTexts(idx);
    agent.classList.remove('is-visible');
    user.classList.remove('is-visible');
    typing.classList.add('is-visible');
    timers.push(window.setTimeout(() => typing.classList.remove('is-visible'), 900));
    timers.push(window.setTimeout(() => agent.classList.add('is-visible'), 1220));
    timers.push(window.setTimeout(() => user.classList.add('is-visible'), 2350));
    timers.push(
      window.setTimeout(() => {
        idx = (idx + 1) % Math.max(flowCount, 1);
        runCycle();
      }, 7000),
    );
  };

  // PORT: the loop runs only while the hero is on screen and the tab visible; it resumes with the next cycle
  const sync = (visible: boolean): void => {
    const shouldRun = visible && !document.hidden;
    if (shouldRun && !running) {
      running = true;
      runCycle();
    } else if (!shouldRun && running) {
      running = false;
      clear();
    }
  };
  let onScreen = true;
  whileVisible(stack, (visible) => {
    onScreen = visible;
    sync(onScreen);
  });
  document.addEventListener('visibilitychange', () => sync(onScreen));
}

/* BAND 3 — INTERACTIVE HOW IT WORKS: 75 ms hover-intent, sticky on mouse-out, 0 px CLS; desktop WAI-ARIA tabs, mobile (<= 760px) accordion */
function initHowItWorks(): void {
  const shell = byId('howStepsShell');
  const list = byId('howStepsList');
  const stage = byId('stepsStage');
  const rail = byId('stepsRailActive');
  const counter = byId('howStepCounter');
  const triggers = [...document.querySelectorAll<HTMLButtonElement>('[data-step-trigger]')];
  const slots = [...document.querySelectorAll<HTMLElement>('[data-step-slot]')];
  const panels = [...document.querySelectorAll<HTMLElement>('[data-step-panel]')];
  if (list === null || triggers.length === 0) return;

  const mobile = window.matchMedia('(max-width: 760px)');
  let active = 0;
  let hoverTimer: number | undefined;

  const updateRail = (): void => {
    const slot = slots[active];
    if (rail === null || slot === undefined) return;
    rail.style.width = `${String(slot.offsetWidth)}px`;
    rail.style.transform = `translateX(${String(slot.offsetLeft)}px)`;
  };

  const syncAriaMode = (): void => {
    const isMobile = mobile.matches;
    if (isMobile) {
      list.removeAttribute('role');
      list.removeAttribute('aria-orientation');
      if (stage !== null) stage.hidden = true;
    } else {
      list.setAttribute('role', 'tablist');
      list.setAttribute('aria-orientation', 'horizontal');
      if (stage !== null) stage.hidden = false;
    }
    triggers.forEach((button, idx) => {
      const isActive = idx === active;
      if (isMobile) {
        button.removeAttribute('role');
        button.removeAttribute('aria-selected');
        button.setAttribute('aria-expanded', String(isActive));
        button.setAttribute('aria-controls', `step-expand-${String(idx + 1)}`);
        button.removeAttribute('tabindex');
      } else {
        button.setAttribute('role', 'tab');
        button.removeAttribute('aria-expanded');
        button.setAttribute('aria-selected', String(isActive));
        button.setAttribute('aria-controls', `step-panel-${String(idx + 1)}`);
        button.setAttribute('tabindex', isActive ? '0' : '-1');
      }
    });
    window.requestAnimationFrame(updateRail);
  };

  const setActiveStep = (idx: number, moveFocus: boolean): void => {
    if (idx < 0 || idx >= triggers.length) return;
    active = idx;
    if (counter !== null) counter.textContent = `0${String(idx + 1)} / 0${String(triggers.length)}`;
    slots.forEach((slot, i) => slot.classList.toggle('is-active', i === idx));
    triggers.forEach((button, i) => {
      const isActive = i === idx;
      button.classList.toggle('is-active', isActive);
      if (mobile.matches) button.setAttribute('aria-expanded', String(isActive));
      else {
        button.setAttribute('aria-selected', String(isActive));
        button.setAttribute('tabindex', isActive ? '0' : '-1');
      }
    });
    panels.forEach((panel, i) => {
      const isActive = i === idx;
      panel.classList.toggle('is-active', isActive);
      panel.setAttribute('aria-hidden', String(!isActive));
    });
    window.requestAnimationFrame(updateRail);
    if (moveFocus) triggers[idx]?.focus();
  };

  slots.forEach((slot, idx) => {
    // Hover anywhere on the horizontal step card with 75ms hover-intent debounce (sticky on mouse-out)
    slot.addEventListener('pointerenter', (event) => {
      if (event.pointerType !== 'mouse' || mobile.matches) return;
      window.clearTimeout(hoverTimer);
      hoverTimer = window.setTimeout(() => setActiveStep(idx, false), 75);
    });
    slot.addEventListener('pointerleave', (event) => {
      if (event.pointerType !== 'mouse') return;
      window.clearTimeout(hoverTimer);
    });
  });

  triggers.forEach((button, idx) => {
    button.addEventListener('click', () => {
      window.clearTimeout(hoverTimer);
      setActiveStep(idx, false);
    });
    button.addEventListener('keydown', (event) => {
      if (mobile.matches) return;
      let next: number | null = null;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (idx + 1) % triggers.length;
      else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp')
        next = (idx - 1 + triggers.length) % triggers.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = triggers.length - 1;
      if (next !== null) {
        event.preventDefault();
        window.clearTimeout(hoverTimer);
        setActiveStep(next, true);
      }
    });
  });

  const observer = new ResizeObserver(updateRail);
  observer.observe(list);
  for (const slot of slots) observer.observe(slot);
  mobile.addEventListener('change', syncAriaMode);

  // Cursor-tracking warm radial spotlight across the stage card
  shell?.addEventListener('pointermove', (event) => {
    if (event.pointerType !== 'mouse') return;
    const rect = shell.getBoundingClientRect();
    const x = ((event.clientX - rect.left) / rect.width) * 100;
    const y = ((event.clientY - rect.top) / rect.height) * 100;
    shell.style.setProperty('--mx', `${x.toFixed(1)}%`);
    shell.style.setProperty('--my', `${y.toFixed(1)}%`);
  });

  setActiveStep(active, false);
  syncAriaMode();
  window.addEventListener('load', updateRail);
  void document.fonts.ready.then(updateRail);
}

/* BAND 6 — SCROLL-TRIGGERED 3-CARD DECK SHUFFLE / DEAL-OUT */
function initPricingDeckShuffle(): void {
  const cluster = byId('pricingCluster');
  if (cluster === null) return;
  if (prefersReduced()) {
    cluster.classList.add('is-dealt');
    return;
  }
  cluster.classList.add('is-deck-ready');

  let dealt = false;
  const dealDeck = (): void => {
    if (dealt) return;
    dealt = true;
    window.requestAnimationFrame(() => cluster.classList.add('is-dealt'));
  };
  const isVisibleNow = (): boolean => {
    const rect = cluster.getBoundingClientRect();
    return rect.top < window.innerHeight * 0.94 && rect.bottom > 0;
  };
  if (isVisibleNow()) {
    window.setTimeout(dealDeck, 120);
    return;
  }

  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries)
        if (entry.isIntersecting) {
          dealDeck();
          observer.disconnect();
        }
    },
    { threshold: 0.15, rootMargin: '0px 0px -20px 0px' },
  );
  observer.observe(cluster);

  // Belt-and-suspenders scroll fallback so cards never stay stuck stacked
  const onScroll = (): void => {
    if (!isVisibleNow()) return;
    dealDeck();
    observer.disconnect();
    window.removeEventListener('scroll', onScroll);
  };
  window.addEventListener('scroll', onScroll, { passive: true });
}

initDualState();
initDrawer();
initHowItWorks();
initPricingDeckShuffle();
initUniversityLogoRotation();
initHeroLiveChat();
