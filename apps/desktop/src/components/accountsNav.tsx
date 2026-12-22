/**
 * The accounts nav: Terminals / Teams / Collections / Organization, written once.
 *
 * These are pages you travel between, and they all sit under ONE bar, the workspace's:
 * the pages are drawn under it (AccountsShell → Workspace's `page`), so the bar never
 * changes under the cursor. Its buttons follow rights and the server's switches, never the
 * page. Pages used to cover the workspace with a bar of their own, first holding Close and
 * the identity pastille, later this nav too, and every hop lost Files, Quick SSH and Agents.
 *
 * The admin console's left rail also says Teams and Collections — the organisation's, not
 * yours. Leaving the console by picking where to go was worth more than that ambiguity, so
 * the console sits under this nav like the other pages.
 *
 * One surface is deliberately without it: an **admin-only deployment** (`serveWebui:
 * false`), where the console is the whole surface: there is no workspace and no /teams page
 * to reach, so the nav would offer routes that render nothing.
 */

import { useRoutePath, navigate } from '../store/route';
import { useTranslation } from '../i18n/i18n';
import { useServerSession } from '../store/serverSessionStore';
import { IconCollection, IconShield, IconTerminal, IconUsers } from './icons';
import { isNativeShell } from '../utils/nativeShell';
import type { NavAction } from './OverflowNav';

export function useAccountsNav(): NavAction[] {
  const { t } = useTranslation();
  const { user, mode } = useServerSession();
  const path = useRoutePath();
  if (!user || mode?.serveWebui === false) return [];

  // Org management is open to admins AND managers; the console filters its own
  // sections by role. A deployment may also serve the client without the console.
  const canManage =
    (user.role === 'admin' || user.role === 'manager') && mode?.serveAdmin !== false;
  // The desktop shell and managers say "Organization": server settings are web-only.
  const orgLabel = isNativeShell() || user.role === 'manager' ? t('anav.org') : t('anav.admin');

  const nav: NavAction[] = [
    // The way back, NAMED. It replaces the ✕ the pages used to carry: a nav of four
    // destinations says where you are going, where a Close only says "not here". It is
    // marked as the page you are on when the workspace shows, like every other entry:
    // the toolbar's Terminal button used to mark that page, and an instance whose shell is
    // turned off has none, which left the workspace the one page the nav did not name.
    {
      id: 'app',
      label: t('anav.terminals'),
      title: t('anav.terminalsHint'),
      icon: <IconTerminal className="h-4 w-4" />,
      onClick: () => navigate('/'),
      active: path === '/',
    },
    {
      id: 'teams',
      label: t('anav.teams'),
      icon: <IconUsers className="h-4 w-4" />,
      onClick: () => navigate('/teams'),
      active: path === '/teams',
    },
    {
      id: 'collections',
      label: t('anav.collections'),
      title: t('anav.collectionsHint'),
      icon: <IconCollection className="h-4 w-4" />,
      onClick: () => navigate('/collections'),
      active: path === '/collections',
    },
  ];
  if (canManage)
    nav.push({
      id: 'admin',
      label: orgLabel,
      title: isNativeShell() || user.role === 'manager' ? t('anav.orgHint') : t('anav.adminHint'),
      icon: <IconShield className="h-4 w-4" />,
      onClick: () => navigate('/admin'),
      active: path === '/admin',
    });
  return nav;
}
