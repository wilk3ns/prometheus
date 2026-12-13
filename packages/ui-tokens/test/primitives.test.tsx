import { cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { userEvent } from '@testing-library/user-event';
import { useState } from 'preact/hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Button,
  ButtonLink,
  CONSENT_INPUT_ATTRIBUTE,
  Checkbox,
  ConsentCheckbox,
  Dialog,
  EmptyState,
  ErrorState,
  InlineStatus,
  LanguageSwitch,
  PRIMARY_CTA_SELECTOR,
  Skeleton,
  TextArea,
  TextField,
  ToastRegion,
} from '../src/primitives/index.js';
import { problemMessage } from '../src/problem/index.js';

afterEach(cleanup);

describe('Button', () => {
  it('marks only the Ember primary as the viewport CTA and defaults to type=button', () => {
    const { container } = render(
      <>
        <Button variant="primary">Pay</Button>
        <Button variant="ink">Save</Button>
        <Button>Cancel</Button>
        <ButtonLink href="/en/start" variant="neutral">
          Start
        </ButtonLink>
      </>,
    );
    expect(container.querySelectorAll(PRIMARY_CTA_SELECTOR)).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Pay' }).getAttribute('type')).toBe('button');
    expect(screen.getByRole('link', { name: 'Start' }).getAttribute('href')).toBe('/en/start');
  });

  it('keeps focus and swallows clicks while loading, announcing busy', async () => {
    const onClick = vi.fn();
    render(
      <Button loading onClick={onClick}>
        Send
      </Button>,
    );
    const button = screen.getByRole('button', { name: 'Send' });
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.hasAttribute('disabled')).toBe(false);
    button.focus();
    await userEvent.click(button);
    expect(onClick).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(button);
  });

  it('is operable from the keyboard', async () => {
    const onClick = vi.fn();
    render(<Button onClick={onClick}>Go</Button>);
    await userEvent.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Go' }));
    await userEvent.keyboard('{Enter}');
    await userEvent.keyboard(' ');
    expect(onClick).toHaveBeenCalledTimes(2);
  });
});

describe('fields', () => {
  it('labels the input and wires hint and error into its description', () => {
    render(
      <TextField label="Email" hint="We send the receipt here." error="Check this field." type="email" />,
    );
    const input = screen.getByLabelText('Email');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    const described = (input.getAttribute('aria-describedby') ?? '')
      .split(' ')
      .map((id) => document.getElementById(id)?.textContent);
    expect(described).toEqual(['We send the receipt here.', 'Check this field.']);
  });

  it('has no invalid state or description without an error', () => {
    render(<TextField label="Name" />);
    const input = screen.getByLabelText('Name');
    expect(input.hasAttribute('aria-invalid')).toBe(false);
    expect(input.hasAttribute('aria-describedby')).toBe(false);
  });

  it('counts code points against the limit and flags the soft threshold', () => {
    const { rerender } = render(<TextArea label="Note" value="" maxLength={350} softLimit={280} />);
    expect(screen.getByText('0 / 350')).toBeTruthy();
    rerender(<TextArea label="Note" value={'\u{1F525}'.repeat(281)} maxLength={350} softLimit={280} />);
    const counter = screen.getByText('281 / 350');
    expect(counter.className).toMatch(/counterSoft/);
    const area = screen.getByLabelText('Note');
    expect(area.getAttribute('aria-describedby')).toContain(counter.id);
  });

  it('renders a consent checkbox unchecked unless the state says otherwise, toggled by its label', async () => {
    function Consent() {
      const [checked, setChecked] = useState(false);
      return (
        <Checkbox
          label="I agree to the terms"
          checked={checked}
          onChange={(event) => setChecked(event.currentTarget.checked)}
        />
      );
    }
    render(<Consent />);
    const box = screen.getByRole<HTMLInputElement>('checkbox', { name: 'I agree to the terms' });
    expect(box.checked).toBe(false);
    await userEvent.click(screen.getByText('I agree to the terms'));
    expect(box.checked).toBe(true);
  });
});

describe('Dialog', () => {
  function Harness({ dismissible = true }: { dismissible?: boolean }) {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          Open
        </button>
        <Dialog
          open={open}
          onClose={() => setOpen(false)}
          title="Confirm refund"
          description="Check the amount before you approve."
          locale="az"
          dismissible={dismissible}
          actions={<Button variant="ink">Approve</Button>}
        >
          <p>Body</p>
        </Dialog>
      </>
    );
  }

  it('is a labelled, described dialog with a localized close button and focus return', async () => {
    render(<Harness />);
    const opener = screen.getByRole('button', { name: 'Open' });
    opener.focus();
    await userEvent.click(opener);
    const dialog = screen.getByRole('dialog', { name: 'Confirm refund' });
    expect(dialog.hasAttribute('open')).toBe(true);
    expect(dialog.getAttribute('aria-describedby')).toBe(
      screen.getByText('Check the amount before you approve.').id,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Bağla' }));
    expect(dialog.hasAttribute('open')).toBe(false);
    expect(document.activeElement).toBe(opener);
  });

  it('closes on Escape (cancel) when dismissible, and ignores it when not', async () => {
    const { unmount } = render(<Harness />);
    await userEvent.click(screen.getByRole('button', { name: 'Open' }));
    const dialog = screen.getByRole('dialog');
    fireEvent(dialog, new Event('cancel', { cancelable: true }));
    expect(dialog.hasAttribute('open')).toBe(false);
    unmount();

    render(<Harness dismissible={false} />);
    await userEvent.click(screen.getByRole('button', { name: 'Open' }));
    const locked = screen.getByRole('dialog');
    const cancel = new Event('cancel', { cancelable: true });
    fireEvent(locked, cancel);
    expect(cancel.defaultPrevented).toBe(true);
    expect(locked.hasAttribute('open')).toBe(true);
    expect(screen.queryByRole('button', { name: 'Bağla' })).toBeNull();
  });
});

describe('Dialog: non-dismissible holds against every native close request (MED-3)', () => {
  function Locked({ onClose }: { onClose: () => void }) {
    return (
      <Dialog open onClose={onClose} title="Payment in progress" locale="en" dismissible={false}>
        <p>Body</p>
      </Dialog>
    );
  }

  it('cancels Escape at keydown, so no close request starts', () => {
    render(<Locked onClose={() => undefined} />);
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    fireEvent(screen.getByRole('dialog'), escape);
    expect(escape.defaultPrevented).toBe(true);
  });

  it('reopens at once when the browser closes it anyway, without calling onClose', async () => {
    const onClose = vi.fn();
    render(<Locked onClose={onClose} />);
    const dialog = screen.getByRole('dialog') as HTMLDialogElement;
    dialog.close(); // what a non-cancelable close request does
    await vi.waitFor(() => expect(dialog.open).toBe(true));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('control: a dismissible dialog does close and report it', async () => {
    const onClose = vi.fn();
    render(
      <Dialog open onClose={onClose} title="Confirm" locale="en">
        <p>Body</p>
      </Dialog>,
    );
    const dialog = screen.getByRole('dialog') as HTMLDialogElement;
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    fireEvent(dialog, escape);
    expect(escape.defaultPrevented).toBe(false);
    dialog.close();
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(dialog.open).toBe(false);
  });
});

describe('ConsentCheckbox (MED-5: never pre-ticked by construction)', () => {
  it("starts unticked on every mount, reports the person's act and is findable by the first-paint check", async () => {
    const onChange = vi.fn();
    const { unmount } = render(<ConsentCheckbox label="Waiver text" onChange={onChange} />);
    const box = screen.getByRole('checkbox', { name: 'Waiver text' }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(box.hasAttribute(CONSENT_INPUT_ATTRIBUTE)).toBe(true);
    expect(box.getAttribute('autocomplete')).toBe('off');
    await userEvent.click(box);
    expect(box.checked).toBe(true);
    expect(onChange).toHaveBeenLastCalledWith(true);
    await userEvent.click(box);
    expect(onChange).toHaveBeenLastCalledWith(false);
    unmount();
    render(<ConsentCheckbox label="Waiver text" onChange={onChange} />);
    expect((screen.getByRole('checkbox', { name: 'Waiver text' }) as HTMLInputElement).checked).toBe(false);
  });

  it('cannot be told to render ticked: a type error, and ignored at run time', () => {
    const forced = { checked: true, defaultChecked: true } as unknown as Record<string, never>;
    // @ts-expect-error -- MED-5: `checked` is not a prop of a consent box
    const typed = <ConsentCheckbox label="Typed" onChange={() => undefined} checked />;
    render(
      <>
        {typed}
        <ConsentCheckbox label="Forced" onChange={() => undefined} {...forced} />
      </>,
    );
    for (const name of ['Typed', 'Forced'])
      expect((screen.getByRole('checkbox', { name }) as HTMLInputElement).checked).toBe(false);
  });

  it('failing control: the plain Checkbox renders whatever it is given', () => {
    render(<Checkbox label="Plain" checked onChange={() => undefined} />);
    expect((screen.getByRole('checkbox', { name: 'Plain' }) as HTMLInputElement).checked).toBe(true);
  });
});

describe('status, states and toasts', () => {
  it('announces errors assertively and other tones politely', () => {
    render(
      <>
        <InlineStatus tone="error" title="Payment failed" />
        <InlineStatus tone="success" title="Saved" />
      </>,
    );
    expect(screen.getByRole('alert').textContent).toContain('Payment failed');
    expect(screen.getByRole('status').textContent).toContain('Saved');
  });

  it('hides skeletons from assistive technology', () => {
    const { container } = render(<Skeleton lines={3} />);
    expect(container.firstElementChild?.getAttribute('aria-hidden')).toBe('true');
    expect(container.querySelectorAll('span')).toHaveLength(3);
  });

  it('renders an empty state at the requested heading level', () => {
    render(<EmptyState as="h3" title="No matches yet" />);
    expect(screen.getByRole('heading', { level: 3, name: 'No matches yet' })).toBeTruthy();
  });

  it('renders a problem with its localized action, and the verbatim regulated copy the surface passes', async () => {
    const onAction = vi.fn();
    const message = problemMessage({ kind: 'network' }, 'ru');
    if (message === null) throw new Error('unreachable');
    render(<ErrorState message={message} onAction={onAction} />);
    await userEvent.click(screen.getByRole('button', { name: 'Попробовать снова' }));
    expect(onAction).toHaveBeenCalledOnce();
    cleanup();

    const regulated = problemMessage({ status: 403, code: 'EU_RESIDENCY_NOT_SUPPORTED' }, 'en');
    if (regulated === null) throw new Error('unreachable');
    render(
      <ErrorState message={regulated} title="(verbatim title from copy)">
        (verbatim body from copy)
      </ErrorState>,
    );
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('(verbatim title from copy)');
    expect(alert.textContent).toContain('(verbatim body from copy)');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('keeps one polite toast region and auto-dismisses, paused while hovered', () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    render(
      <ToastRegion
        locale="en"
        onDismiss={onDismiss}
        toasts={[{ id: 't1', message: 'Saved', tone: 'success', timeoutMs: 4000 }]}
      />,
    );
    const region = screen.getByRole('region', { name: 'Notifications' });
    expect(region.getAttribute('aria-live')).toBe('polite');
    const toast = screen.getByText('Saved').parentElement;
    if (toast === null) throw new Error('unreachable');
    fireEvent.mouseEnter(toast);
    vi.advanceTimersByTime(10_000);
    expect(onDismiss).not.toHaveBeenCalled();
    fireEvent.mouseLeave(toast);
    vi.advanceTimersByTime(4_000);
    expect(onDismiss).toHaveBeenCalledWith('t1');
    vi.useRealTimers();
  });
});

describe('LanguageSwitch', () => {
  it('renders hreflang links with the current one marked and own-language names', () => {
    render(<LanguageSwitch current="az" hrefFor={(locale) => `/${locale}/`} />);
    const nav = screen.getByRole('navigation', { name: 'Dil' });
    const links = nav.querySelectorAll('a');
    expect(
      [...links].map((a) => [a.getAttribute('href'), a.getAttribute('hreflang'), a.getAttribute('lang')]),
    ).toEqual([
      ['/az/', 'az', 'az'],
      ['/ru/', 'ru', 'ru'],
      ['/en/', 'en', 'en'],
    ]);
    expect(screen.getByRole('link', { name: 'AZ Azərbaycanca' }).getAttribute('aria-current')).toBe('true');
    expect(screen.getByRole('link', { name: 'RU Русский' }).hasAttribute('aria-current')).toBe(false);
  });

  it('renders toggle buttons that report a new locale only', async () => {
    const onSelect = vi.fn();
    render(<LanguageSwitch current="en" onSelect={onSelect} />);
    await userEvent.click(screen.getByRole('button', { name: 'EN English', pressed: true }));
    await userEvent.click(screen.getByRole('button', { name: 'RU Русский', pressed: false }));
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('ru');
  });
});
