import { startStubs } from './edge-stubs.ts';

/** The upstream stubs live for the whole run; Playwright calls the returned function as the global teardown. */
export default async function globalSetup(): Promise<() => Promise<void>> {
  return startStubs();
}
