import { useSignal } from '@preact/signals';

/** Probe-only island: proves hydration by toggling `aria-pressed` and counting clicks through a signal. */
export function HydrationProbe({ name }: { name: string }) {
  const presses = useSignal(0);
  return (
    <button
      type="button"
      data-probe={name}
      aria-pressed={presses.value % 2 === 1}
      onClick={() => {
        presses.value += 1;
      }}
    >
      {name} {presses}
    </button>
  );
}
