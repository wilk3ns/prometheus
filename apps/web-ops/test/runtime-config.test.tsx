// ADR-S-T8-04: the page's /runtime-config.js, installed before any module under test reads it
import { installRuntimeConfig } from './runtime';
import { RuntimeConfigError } from '@prometheus/runtime-config';
import { cleanup, render, screen } from '@testing-library/preact';
import { afterEach, describe, expect, it } from 'vitest';
import { runtimeConfig } from '../src/config';
import { docOrigins, safeDocumentUrl } from '../src/modules/m3/documents';
import { Unconfigured } from '../src/unconfigured';

// T8 P3: the back-office under its runtime config.

afterEach(() => {
  cleanup();
  installRuntimeConfig();
});

describe('runtime config (ops.)', () => {
  it('a document link may point at the deployment object store only (origins.blob)', () => {
    expect(docOrigins()).toEqual(['https://blob.example']);
    expect(safeDocumentUrl('https://blob.example/doc?sig=1')).toBe('https://blob.example/doc?sig=1');
    installRuntimeConfig({ origins: { ...runtimeConfig().origins, blob: 'https://other-store.example' } });
    expect(safeDocumentUrl('https://blob.example/doc?sig=1')).toBeNull();
  });

  it('a missing or invalid file throws for the boot to catch (no defaults)', () => {
    installRuntimeConfig(null);
    expect(() => runtimeConfig()).toThrow(RuntimeConfigError);
    installRuntimeConfig({ vendorMode: 'live', turnstileSiteKey: null });
    expect(() => runtimeConfig()).toThrow(/turnstileSiteKey/);
  });

  it('the unconfigured boot is the cockpit header and the network problem note with Retry', () => {
    render(<Unconfigured failure={new RuntimeConfigError('missing')} />);
    expect(screen.getByRole('banner')).toBeTruthy();
    const note = screen.getByTestId('problem');
    expect(note.getAttribute('role')).toBe('alert');
    expect(screen.getByRole('button')).toBeTruthy();
  });
});
