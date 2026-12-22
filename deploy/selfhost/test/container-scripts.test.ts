import { describe, expect, it } from 'vitest';
import { bundleContainerScript } from '../cli/bundle.js';

describe('[T8-P7] the scripts that run inside a container', () => {
  // a job that pulls in a workflow engine or another optional package does not bundle: this is where that shows, not in the middle of a restore
  it.each(['generate-secrets', 'restore-job', 'admin-job'] as const)(
    '%s builds into one text',
    async (name) => {
      const text = await bundleContainerScript(name, { probe: true });
      expect(text.startsWith('const PROMETHEUS_JOB = {"probe":true};')).toBe(true);
    },
    120_000,
  );
});
