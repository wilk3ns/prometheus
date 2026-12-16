import { createLazyRoute, getRouteApi } from '@tanstack/react-router';
import { runtimeConfig } from '../config';
import { IntakeScreen } from '../intake/IntakeScreen';

const intake = getRouteApi('/intake');

/**
 * `/intake`: the Stage 1 call / silent chat (its own chunk with the ported mockup/call.css). `?intake=chat` opens silent chat; so does a
 * deployment whose voice is off (ADR-S-T8-04, ENG-T8 §1.2 item 3: Stage 1 routes cleanly to chat).
 */
export const IntakeRoute = createLazyRoute('/intake')({ component: IntakePage });

function IntakePage() {
  const search = intake.useSearch();
  const voice = runtimeConfig().voice;
  return <IntakeScreen channel={voice && search.intake !== 'chat' ? 'voice' : 'chat'} voice={voice} />;
}
