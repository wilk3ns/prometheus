/**
 * The landing chrome's behaviour (vault mockup/app.js @ 48798e0, the mobile drawer), shared by the landing (mockup/landing.ts) and the
 * pages ported onto its chrome (legal pages, mailbox views; T7 M-A3R), which load only this. PORT (a11y): focus stays inside the open
 * drawer and returns to the menu button; Escape closes it, as in the mockup. Nothing is stored (U-1).
 */
const byId = <T extends HTMLElement>(id: string): T | null => document.getElementById(id) as T | null;

/* MOBILE DRAWER */
export function initDrawer(): void {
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
  // R3b N-6: above 960 px the header nav replaces the drawer (landing.css), so a drawer left open by a widening viewport closes
  const wide = window.matchMedia('(min-width: 961px)');
  wide.addEventListener('change', (event) => {
    if (event.matches) closeDrawer(false);
  });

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
