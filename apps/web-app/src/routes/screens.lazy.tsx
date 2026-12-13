import { createLazyRoute } from '@tanstack/react-router';
import { ProfileGate } from '../gate/ProfileGate';

/** `/welcome`: the 3-step Profile Gate (its own chunk: it carries the COPY-U1 texts it binds). */
export const WelcomeRoute = createLazyRoute('/welcome')({ component: ProfileGate });
