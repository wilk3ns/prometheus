import type { ModuleEntry } from '../nav';

/**
 * A module the caller's role may not open, reached by its URL (the rail never offers it). The ops-api is the authority and would answer every
 * read of it with 403; the page says so instead of asking.
 */
export function Forbidden({ entry }: { readonly entry: ModuleEntry }) {
  return (
    <div class="workspace-pad" data-route="forbidden">
      <div class="module-head">
        <div>
          <div class="module-kicker mono">MODULE {entry.num} &middot; HTTP 403</div>
          <h1 class="module-title">{entry.label}</h1>
        </div>
      </div>
      <div class="triage-empty" role="alert" data-testid="forbidden">
        This module is not part of your role. Ask a SUPER_ADMIN if your work needs it.
      </div>
    </div>
  );
}
