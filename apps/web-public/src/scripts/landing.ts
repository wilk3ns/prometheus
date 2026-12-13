import { createTelemetry } from '@prometheus/telemetry-core';
import { watchEngagement } from './engagement';

/**
 * The landing's only script: `landing_engaged_10s` through telemetry-core (RAM only, zero storage, GPC honoured; ENG-T7 1.1, U-1). Under
 * Global Privacy Control nothing is measured at all (telemetry-core would refuse the event anyway). The event is flushed the moment it
 * is queued: it is the first step of the funnel and the reader may leave right after.
 */
const nav = navigator as Navigator & { globalPrivacyControl?: boolean };
if (nav.globalPrivacyControl !== true) {
  const lang = document.documentElement.lang;
  const locale = lang === 'az' || lang === 'ru' || lang === 'en' ? lang : undefined;
  const telemetry = createTelemetry({ locale: () => locale });
  watchEngagement({
    onEngaged: () => {
      if (telemetry.track('landing_engaged_10s')) telemetry.flush();
    },
  });
}
