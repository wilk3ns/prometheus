import { createLazyRoute } from '@tanstack/react-router';
import { Enrol } from '../auth/Enrol';

export const Route = createLazyRoute('/enrol')({ component: Enrol });
