import { createLazyRoute, useParams } from '@tanstack/react-router';
import { useMe } from '../caps';
import { Directory } from '../modules/m3/Directory';
import { Student360 } from '../modules/m3/Student360';
import { canOpen, moduleById } from '../nav';
import { isUuid } from '../ui/format';
import { Note } from '../ui/states';
import { Forbidden } from './forbidden';

/** `/m3` is the student directory; `/m3/$applicantId` one student's 360 view (an id in the URL, never a name, an e-mail or a search). */
export const IndexRoute = createLazyRoute('/m3')({ component: Index });
export const StudentRoute = createLazyRoute('/m3/$applicantId')({ component: Student });

function Index() {
  const { caps } = useMe();
  const entry = moduleById('m3');
  return canOpen(entry, caps) ? <Directory /> : <Forbidden entry={entry} />;
}

function Student() {
  const { caps } = useMe();
  const { applicantId } = useParams({ from: '/m3/$applicantId' });
  const entry = moduleById('m3');
  if (!canOpen(entry, caps)) return <Forbidden entry={entry} />;
  if (!isUuid(applicantId))
    return (
      <div class="workspace-pad">
        <Note testId="not-found">There is no student at this address.</Note>
      </div>
    );
  // keyed by the student: nothing of one file (a revealed identity, an open tab, a draft reply) survives into the next
  return <Student360 key={applicantId} applicantId={applicantId.toLowerCase()} />;
}
