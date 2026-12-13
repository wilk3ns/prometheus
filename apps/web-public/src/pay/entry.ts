import { takePayCapability } from './capability';

/**
 * The pay. shell's entry module (ADR-S-T7-13). Its only static import is the side-effect-free `capability` module, so the scrub below is
 * the first code that runs on the page: the token is out of the address bar before the app, Preact, the API client, telemetry or the
 * payment adapter are even fetched. The app arrives through a dynamic import and gets the capability as an argument; nothing stores it.
 */
const capability = takePayCapability();

void import('./boot').then(({ boot }) => {
  boot(capability);
});
