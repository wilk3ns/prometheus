import { createLazyRoute } from '@tanstack/react-router';
import { useMe } from '../caps';
import { Observatory } from '../modules/m8/Observatory';
import { canOpen, moduleById } from '../nav';
import { Forbidden } from './forbidden';

export const Route = createLazyRoute('/m8')({ component: Page });

function Page() {
  const { caps } = useMe();
  const entry = moduleById('m8');
  return canOpen(entry, caps) ? <Observatory /> : <Forbidden entry={entry} />;
}
