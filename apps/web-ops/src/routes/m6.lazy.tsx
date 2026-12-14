import { Navigate, createLazyRoute, useParams } from '@tanstack/react-router';
import { useMe } from '../caps';
import { Commercial } from '../modules/m6/Commercial';
import { firstArea, isAreaId } from '../modules/m6/areas';
import { canOpen, moduleById } from '../nav';
import { Note } from '../ui/states';
import { Forbidden } from './forbidden';

/** `/m6` lands on the first sub-area the role may open. */
export const IndexRoute = createLazyRoute('/m6')({ component: Index });
export const AreaRoute = createLazyRoute('/m6/$area')({ component: Area });

function Index() {
  const { caps } = useMe();
  const entry = moduleById('m6');
  if (!canOpen(entry, caps)) return <Forbidden entry={entry} />;
  const area = firstArea(caps);
  return area === null ? (
    <div class="workspace-pad">
      <Note>None of the commercial controls is part of your role.</Note>
    </div>
  ) : (
    <Navigate to="/m6/$area" params={{ area }} replace />
  );
}

function Area() {
  const { caps } = useMe();
  const { area } = useParams({ from: '/m6/$area' });
  const entry = moduleById('m6');
  if (!canOpen(entry, caps)) return <Forbidden entry={entry} />;
  if (!isAreaId(area))
    return (
      <div class="workspace-pad">
        <Note testId="not-found">There is no commercial control at this address.</Note>
      </div>
    );
  return <Commercial area={area} />;
}
