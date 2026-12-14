import { createLazyRoute } from '@tanstack/react-router';
import { useMe } from '../caps';
import { CommandCenter } from '../modules/m1/CommandCenter';
import { canOpen, moduleById } from '../nav';
import { Forbidden } from './forbidden';

export const Route = createLazyRoute('/m1')({ component: Page });

function Page() {
  const { caps } = useMe();
  const entry = moduleById('m1');
  return canOpen(entry, caps) ? <CommandCenter /> : <Forbidden entry={entry} />;
}
