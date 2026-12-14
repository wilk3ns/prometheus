import { Navigate, createLazyRoute } from '@tanstack/react-router';
import { useMe } from '../caps';
import { landingModule } from '../nav';
import { Note } from '../ui/states';

export const Route = createLazyRoute('/')({ component: Home });

/** `/` lands on the first built module the role may open; a role with none is told so (docs/08 M1 becomes home once it is built). */
function Home() {
  const { caps } = useMe();
  const target = landingModule(caps);
  if (target === 'm7') return <Navigate to="/m7" replace />;
  if (target === 'm8') return <Navigate to="/m8" replace />;
  return (
    <div class="workspace-pad" data-route="home">
      <Note testId="no-module">
        None of the live back-office modules (07 Looking Glass, 08 Observatory) is part of your role yet. The
        other modules ship in later parts.
      </Note>
    </div>
  );
}
