import { createLazyRoute } from '@tanstack/react-router';
import { useMe } from '../caps';
import { LookingGlass } from '../modules/m7/LookingGlass';
import { canOpen, moduleById } from '../nav';
import { Forbidden } from './forbidden';

export const Route = createLazyRoute('/m7')({ component: Page });

function Page() {
  const { caps } = useMe();
  const entry = moduleById('m7');
  return canOpen(entry, caps) ? <LookingGlass /> : <Forbidden entry={entry} />;
}
