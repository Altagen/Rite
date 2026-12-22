/**
 * The right-hand controls of the admin-only deployment's console (`serveWebui: false`): the
 * notifications bell and the identity pastille (Settings + Sign out). Render it after the
 * header's `.m-spacer`.
 *
 * Everywhere else there is one bar, the workspace's, and Teams / Collections / the console /
 * the notifications are pages drawn under it (AccountsShell → Workspace's `page`). Those pages
 * used to cover the workspace with a bar of their own carrying only the nav, the bell and the
 * pastille, so Files, Quick SSH and Agents vanished on every hop. The bar's buttons follow the
 * person's rights and the server's switches, never the page.
 *
 * Standalone, there is no workspace behind the console: no nav (accountsNav.tsx returns none
 * there, its routes would render nothing), no Esc back, and no Close — the ✕ was retired when
 * the nav's named way back replaced it.
 */

import { useServerSession } from '../store/serverSessionStore';
import { useSettingsModal } from '../store/settingsModal';
import { AccessRequestsBell } from './AccessRequestsInbox';
import { ProfilePastille } from './ProfilePastille';

export function OverlayHeaderControls() {
  const { user, mode, logout } = useServerSession();
  const setSettingsOpen = useSettingsModal((s) => s.setOpen);
  return (
    <>
      <AccessRequestsBell />
      {user && (
        <ProfilePastille
          username={user.username}
          role={user.role}
          instanceName={mode?.instanceName}
          onSettings={() => setSettingsOpen(true)}
          onSignOut={() => logout()}
        />
      )}
    </>
  );
}
