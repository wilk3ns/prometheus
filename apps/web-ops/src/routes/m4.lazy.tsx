import { Navigate, createLazyRoute, useParams } from '@tanstack/react-router';
import { useMe } from '../caps';
import { Studio, firstM4Area, isM4Area } from '../modules/m4/Studio';
import { canOpen, moduleById } from '../nav';
import { Note } from '../ui/states';
import { Forbidden } from './forbidden';

/** `/m4` lands on the first Wiki Studio area the role may open; `/m4/$area` is one area. */
export const IndexRoute = createLazyRoute('/m4')({ component: Index });
export const AreaRoute = createLazyRoute('/m4/$area')({ component: Area });

function Index() {
  const { caps } = useMe();
  const entry = moduleById('m4');
  if (!canOpen(entry, caps)) return <Forbidden entry={entry} />;
  const area = firstM4Area(caps);
  return area === null ? (
    <div class="workspace-pad">
      <Note>None of the Wiki Studio is part of your role.</Note>
    </div>
  ) : (
    <Navigate to="/m4/$area" params={{ area }} replace />
  );
}

function Area() {
  const { caps } = useMe();
  const { area } = useParams({ from: '/m4/$area' });
  const entry = moduleById('m4');
  if (!canOpen(entry, caps)) return <Forbidden entry={entry} />;
  if (!isM4Area(area))
    return (
      <div class="workspace-pad">
        <Note testId="not-found">There is no Wiki Studio area at this address.</Note>
      </div>
    );
  return <Studio area={area} />;
}
