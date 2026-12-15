import { createLazyRoute, getRouteApi } from '@tanstack/react-router';
import { IntakeScreen } from '../intake/IntakeScreen';

const intake = getRouteApi('/intake');

/** `/intake`: the Stage 1 call / silent chat (its own chunk with the ported mockup/call.css). `?intake=chat` opens silent chat. */
export const IntakeRoute = createLazyRoute('/intake')({ component: IntakePage });

function IntakePage() {
  const search = intake.useSearch();
  return <IntakeScreen channel={search.intake === 'chat' ? 'chat' : 'voice'} />;
}
