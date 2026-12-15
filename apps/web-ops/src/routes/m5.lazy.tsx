import { createLazyRoute } from '@tanstack/react-router';
import { useMe } from '../caps';
import { Portals } from '../modules/m5/Portals';
import { canOpen, moduleById } from '../nav';
import { Forbidden } from './forbidden';

export const Route = createLazyRoute('/m5')({ component: Page });

function Page() {
  const { caps } = useMe();
  const entry = moduleById('m5');
  return canOpen(entry, caps) ? <Portals /> : <Forbidden entry={entry} />;
}
