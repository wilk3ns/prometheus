import { createLazyRoute } from '@tanstack/react-router';
import { useMe } from '../caps';
import { Telemetry } from '../modules/m2/Telemetry';
import { canOpen, moduleById } from '../nav';
import { Forbidden } from './forbidden';

export const Route = createLazyRoute('/m2')({ component: Page });

function Page() {
  const { caps } = useMe();
  const entry = moduleById('m2');
  return canOpen(entry, caps) ? <Telemetry /> : <Forbidden entry={entry} />;
}
