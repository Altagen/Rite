/**
 * Workspace — the context-agnostic app surface (connections + terminals + panes).
 *
 * Shared across contexts (local vault, remote server, web). It knows nothing about
 * *how* auth works: the enclosing shell passes an `auth` prop (is the vault
 * locked? how to lock? how to render the unlock modal?), so the same workspace
 * serves the local master-password vault and the accounts session (ADR 0014).
 */

import { useEffect, useMemo, useState, useRef, useCallback, type ReactNode } from 'react';
import { useShortcut } from '../shortcuts/useShortcut';
import { navigate } from '../store/route';
import { askConfirm } from '../utils/confirmPrompt';
import { createPortal } from 'react-dom';
import { Backend } from '../utils/backend';
import { RiteHttpError } from '../utils/httpError';
import { isQuickSsh, keptLeaf, keptTree } from '../store/closedPanes';
import { disposeAllPanes, paneKind } from '../panes/registry';
import {
  planLayout,
  layoutFromPlans,
  NEW_TAB_CWD_HOME,
  type Layout,
  type LayoutPane,
  type TabPlan,
} from '../store/layoutsFormat';
// Reading a live pane tree back into a plan, so a duplicate goes through the same
// opener a layout does rather than a second tree-walker.
import { isQuickConnection, planFromTree } from '../store/tabPlan';
import { useLayouts, startupAlreadyRan, markStartupRan } from '../store/layouts';
import { useToolbar } from '../store/toolbar';
import { type ConnectionInfo, type ConnectionsSource } from '../store/connectionsStore';
import { useSettingsStore } from '../store/settingsStore';
import { useFocusMode } from '../store/focusMode';
import { SecretPrompt } from './SecretPrompt';
import { useTranslation } from '../i18n/i18n';
import { LibrarySidebar } from './LibrarySidebar';
import { ProfilePastille } from './ProfilePastille';
import { VaultPastille } from './VaultPastille';
import { OverflowNav, type NavAction } from './OverflowNav';
import { useSettingsModal } from '../store/settingsModal';
import { CommandPalette } from './CommandPalette';
import { ShortcutsCheatsheet } from './ShortcutsCheatsheet';
import { useBroadcast } from '../store/broadcast';
import { ConnectionForm } from './ConnectionForm';
import { TerminalManager, type TerminalSession } from './TerminalManager';
import { CollectionView } from './CollectionView';
import { MachineDashboard } from './MachineDashboard';
import { MemberPicker } from './MemberPicker';
import { BoardModal } from './BoardModal';
import { CollectionEditDialog } from './CollectionEditDialog';
import { CollectionFolderDialog } from './CollectionFolderDialog';
import { IconTerminal, IconBolt, IconLock, IconChevronDown, IconFolder } from './icons';
import { LibraryFolderDialog } from './LibraryFolderDialog';
import { MoveToFolderDialog } from './MoveToFolderDialog';
import { MoveMachineDialog } from './MoveMachineDialog';
import { useLibraryTree } from '../store/libraryTree';
import {
  useServerSession,
  quickSshAllowed,
  serverShellChoices,
  effectiveServerShell,
} from '../store/serverSessionStore';
import { deleteCollectionFolder } from '../utils/collectionHeader';
import { Settings } from './Settings';
import { QuickSSHModal, type QuickSSHConnectionInfo } from './QuickSSHModal';
import { ImportSSHConfigModal } from './ImportSSHConfigModal';
import { ImportSSHPasteModal } from './ImportSSHPasteModal';
import { HostKeyModal, type HostKeyPrompt } from './HostKeyModal';
import { KbdInteractiveModal, type KbdChallenge } from './KbdInteractiveModal';
import { PreconnectModal } from './PreconnectModal';
import { PortForwardModal } from './PortForwardModal';
import { ContextPill } from './ContextPill';
import {
  isNativeShell,
  nativeVaults,
  nativeContext,
  sendVaultCommand,
  setNativeFullscreen,
  requestOpenContext,
  requestSwitchContext,
  requestReloadContext,
  onVaultsChanged,
  openCreateVault,
  onCreateVault,
  type NativeVault,
} from '../utils/nativeShell';
import {
  instanceChoosesShell,
  localTerminalOffered,
  shellControls,
  shellToStart,
} from '../utils/localShellSource';
import { newTabCwdStart } from '../utils/newTabCwd';
import { SHELL_CANDIDATES } from '../utils/shells';
import { VaultRemoveDialog } from './VaultRemoveDialog';
import { CreateVaultDialog } from './CreateVaultDialog';
import { transport } from '../utils/transport';
import { Toast } from './Toast';
import { FilesMachines, FilesSessions } from '../utils/filesSessions';
import { TransfersPanel } from './TransfersPanel';
import { ErrorBoundary } from './ErrorBoundary';
import {
  AnyPaneNode,
  SplitDirection,
  Tab,
  type FilesSide,
  type LeafPaneNode,
  type SplitTarget,
} from '../types/pane';
import {
  createTerminalPane,
  createAgentPane,
  createFilesPane,
  updateLeaf,
  createSplitPane,
  splitPane,
  closePane,
  setFocusedPane,
  updateSplitRatio,
  getFocusedPane,
  getAllPanes,
  getAllSessions,
  getSessionsInPane,
  extractPane,
  reorganizePane,
  findPaneById,
  swapPanes,
  getFirstLeafPane,
  isLeaf,
  paneSlot,
  insertAtSlot,
  mapLeaves,
  type PaneSlot,
} from '../utils/paneTree';
import { AgentManager } from './AgentManager';
import { offersFrom } from '../store/labelsFormat';
import { LabelManager, type LabelTarget } from './LabelManager';
import { SnippetsModal } from './SnippetsModal';
import { SaveLayoutDialog } from './SaveLayoutDialog';
import { acceptedVocab, formatVocab, type VocabWord } from '../store/labelsFormat';
import { useInstanceLabels } from '../store/instanceLabels';
import { useMarks } from '../store/marks';
import {
  agentResumeArgv,
  agentResumeCmd,
  agentOpenFileCmd,
  agentStartArgv,
  agentStartCmd,
  shippedAdapter,
  type DiscoveredConversation,
  type ShippedAdapter,
} from '../utils/agentAdapters';
import riteLandscape from '../assets/rite.png';
import { deviceStore } from '../utils/deviceStore';

const SIDEBAR_WIDTH_KEY = 'rite-sidebar-width';

/**
 * A pane or a tab that was closed, kept so it can be opened again. In memory only, per
 * window, newest last: what comes back is a new session on the same target, never the
 * old one, so there is nothing here worth keeping past the window.
 */
type ClosedEntry =
  | {
      kind: 'pane';
      /** The node as it was: its kind, its target, where a files pane was asked to open. */
      leaf: LeafPaneNode;
      tabId: string;
      tabName: string;
      /** Where it sat beside the pane that took its place; null when it was alone. */
      slot: PaneSlot | null;
    }
  | { kind: 'tab'; name: string; tree: AnyPaneNode };

/** How many closes are remembered. A reflex, not a history. */
const CLOSED_CAP = 20;

/** Can this pane come back? Not a Quick SSH one (`store/closedPanes`). */
const reopenable = (leaf: LeafPaneNode) => !isQuickSsh(leaf);
const SIDEBAR_DEFAULT = 290;
const clampSidebar = (w: number) => Math.round(Math.min(640, Math.max(220, w)));

/**
 * How the enclosing shell exposes its auth/lock to the workspace. Local vault:
 * master-password lock + UnlockScreen. Accounts (later): the vault-key idle lock.
 */
export interface WorkspaceAuth {
  isLocked: boolean;
  // First run for THIS window's local vault: no master password set yet, so "unlock" is really
  // "create a vault". Undefined for accounts contexts (no first-run master-password concept).
  isFirstRun?: boolean;
  lock: () => void;
  renderUnlockModal: (props: { onClose: () => void }) => ReactNode;
}

/** How close to the left edge reveals the arrow for a closed sidebar, in CSS pixels.
    48 is the mock's rail width, so the arrow appears where it will be drawn. */
const REVEAL_EDGE = 48;

export function Workspace({
  auth,
  conns,
  headerExtra,
  instanceName,
  identity,
  navActions,
  page,
}: {
  auth: WorkspaceAuth;
  conns: ConnectionsSource;
  // A shell-provided slot in the header's action cluster (e.g. the admin surface
  // entry for an org-admin). Context-agnostic: local shells pass nothing.
  headerExtra?: ReactNode;
  // A global instance name (accounts context) shown by the brand so users can
  // tell which server they're on. The browser has no context pill.
  instanceName?: string | null;
  // Accounts context only: the signed-in identity. When present, the header shows the
  // profile pastille (Settings + Sign out live in its menu) instead of the standalone
  // gear + lock. Local vault shells pass nothing and keep the gear/lock controls.
  identity?: { username: string; role: string };
  // Accounts context only: the collapsible header nav (Teams / Collections / Admin). Rendered
  // through OverflowNav so it folds into a "⋯" menu before the row wraps. Local shells omit it.
  navActions?: NavAction[];
  // Accounts context only: the page the route names (Teams, Collections, the console, the
  // notifications), drawn over the work area and UNDER this bar. The bar is one bar: its
  // buttons follow rights and switches, never the page. A button that acts on the workspace
  // (Terminal, Files, Quick SSH, Agents, focus) goes back to it first, then does what it says.
  page?: ReactNode;
}) {
  const { isLocked, lock } = auth;
  // Leave the page for the workspace; a no-op on the workspace itself and in local mode.
  const leavePage = () => {
    if (page) navigate('/');
  };
  // First run = no master password on this window's vault yet ⇒ "unlock" is really "create".
  const isFirstRun = auth.isFirstRun ?? false;
  const { t } = useTranslation();
  // Locking moved into the pastille's menu, so it gets a chord: a safety action should
  // not cost a click and an aim (ADR-less, but see commands.ts for why Mod+Shift+L).
  useShortcut('vault.lock', () => lock(), !isLocked && !identity);
  // Locked-state vault picker (ADR 0014 multi-vault): the vaults the shell knows about + which
  // one this window holds, so "no vault open" offers the list + new/open instead of one button.
  const lockedVaults = isNativeShell() ? nativeVaults() : [];
  const currentVaultPath = nativeContext()?.path ?? null;
  // A brand-new vault whose master password was never set: the shell created its `.db` and
  // switched this window onto it with a `pendingLabel`, but it's not in the roster yet. Once
  // registered (vault-ready), it appears in `nativeVaults()` and is no longer "pending".
  // Only a *user-created* new vault (kind:'local') offers the abandon+delete dialog on ×; the
  // default launch window (kind:'hub') is base-first — its × just returns to the base workspace.
  const pendingCtx = isNativeShell() ? nativeContext() : undefined;
  const pendingNewVaultPath =
    pendingCtx?.kind === 'local' &&
    pendingCtx?.pendingLabel &&
    pendingCtx.path &&
    !lockedVaults.some((v) => v.path === pendingCtx.path)
      ? pendingCtx.path
      : null;
  const { connections, selectedConnectionId } = conns;
  const fetchConnections = conns.refresh;
  const deleteConnection = conns.remove;
  const selectConnection = conns.select;
  const { settings, fetchSettings, updateSettings } = useSettingsStore();

  const [showForm, setShowForm] = useState(false);
  const [editingConnection, setEditingConnection] = useState<ConnectionInfo | null>(null);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [connectionToDelete, setConnectionToDelete] = useState<ConnectionInfo | null>(null);
  const [showImportSSH, setShowImportSSH] = useState(false);
  const [importCollectionId, setImportCollectionId] = useState<string | null>(null);
  const [showNewMenu, setShowNewMenu] = useState(false);
  const [sidebarQuery, setSidebarQuery] = useState('');

  // Tab groups state - each tab has its own pane tree
  const [tabGroups, setTabGroups] = useState<Tab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);

  // Sidebar state
  const [isSidebarOpen, setIsSidebarOpen] = useState(true);
  // The sidebar's width, dragged from its right edge and kept on this device: a machine's
  // name is cut at the default, and only the person knows how much room theirs need.
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    const stored = Number(deviceStore.getItem(SIDEBAR_WIDTH_KEY));
    return Number.isFinite(stored) && stored > 0 ? clampSidebar(stored) : SIDEBAR_DEFAULT;
  });
  const [resizingSidebar, setResizingSidebar] = useState(false);
  // The handle exists only once the sidebar is fully open. While it slides in or out its
  // width is an animation frame, not `sidebarWidth`, and a drag started there would jump.
  const [sidebarSettled, setSidebarSettled] = useState(true);
  const sidebarWasOpen = useRef(isSidebarOpen);
  useEffect(() => {
    if (sidebarWasOpen.current === isSidebarOpen) return;
    sidebarWasOpen.current = isSidebarOpen;
    setSidebarSettled(false);
    // `transitionend` does not fire in a hidden window; the slide lasts 300 ms.
    const settle = setTimeout(() => setSidebarSettled(true), 400);
    return () => clearTimeout(settle);
  }, [isSidebarOpen]);
  const startSidebarResize = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    // No text selection while dragging. Not `preventDefault`, which would also cancel the
    // double-click that restores the default width.
    document.body.classList.add('select-none');
    const startX = e.clientX;
    const startWidth = sidebarWidth;
    let width = startWidth;
    setResizingSidebar(true);
    const move = (ev: PointerEvent) => {
      width = clampSidebar(startWidth + ev.clientX - startX);
      setSidebarWidth(width);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      setResizingSidebar(false);
      document.body.classList.remove('select-none');
      if (width !== startWidth) deviceStore.setItem(SIDEBAR_WIDTH_KEY, String(width));
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  const resetSidebarWidth = () => {
    setSidebarWidth(SIDEBAR_DEFAULT);
    deviceStore.setItem(SIDEBAR_WIDTH_KEY, String(SIDEBAR_DEFAULT));
  };
  // Whether the pointer is near the left edge, which is the only thing that shows the
  // reveal arrow for a collapsed library (see the arrow below).
  const [nearLeftEdge, setNearLeftEdge] = useState(false);
  // Focus mode (client/native only): hide the header so terminals fill the screen. `active` + the
  // auto-collapse-sidebar preference live in a small store; `reveal` is local (hover-to-peek).
  const focusActive = useFocusMode((s) => s.active);
  const setFocusActive = useFocusMode((s) => s.setActive);
  const focusAutoCollapse = useFocusMode((s) => s.autoCollapse);
  const [focusReveal, setFocusReveal] = useState(false);
  const sidebarBeforeFocusRef = useRef(true);
  // Settings modal is global (store) so the standalone admin console can open it too; here we own
  // the toggle. The modal element is rendered by this component in local mode, and by AccountsShell
  // in a server session (so it is there without a Workspace, on an admin-only deployment).
  const showSettings = useSettingsModal((s) => s.open);
  const setShowSettings = useSettingsModal((s) => s.setOpen);
  // The palette, and one action reachable only through it. Registering `settings.open`
  // here is what makes it runnable at all: the registry holds a command while a mounted
  // component implements it, and this is the component that always is (see
  // `shortcuts/registry.ts`). They run locked too: the workspace is usable without a vault
  // (base-first, ADR 0014), and with these off a fresh install had no palette, no Settings
  // chord and no Ctrl+Tab until a vault existed.
  // `layouts` is the palette narrowed to the layouts, which `layouts.launch` opens.
  const [paletteOpen, setPaletteOpen] = useState<false | 'all' | 'layouts'>(false);
  const [cheatsheetOpen, setCheatsheetOpen] = useState(false);
  useShortcut('palette.open', () => setPaletteOpen('all'));
  useShortcut('settings.open', () => setShowSettings(true));
  useShortcut('shortcuts.cheatsheet', () => setCheatsheetOpen(true));

  /**
   * Broadcasting: every keystroke in the active tab also reaches its other panes.
   *
   * The session ids are published to the store by this component, because it is the one
   * that holds the trees. They are REPUBLISHED while the mode is on, so a pane opened
   * mid-broadcast joins and a closed one drops out — `synchronize-panes` includes new
   * panes too, and a stale list would silently stop reaching one of them.
   */
  const broadcastTab = useBroadcast((s) => s.tabId);
  const toggleBroadcast = useBroadcast((s) => s.toggle);
  const retargetBroadcast = useBroadcast((s) => s.retarget);
  // Sessions, not panes: a files pane holds none and takes no keystrokes.
  const activeSessions = (tabId: string | null) =>
    getAllSessions(tabGroups.find((t) => t.id === tabId)?.paneTree ?? null).map((s) => s.id);
  useShortcut(
    'terminal.broadcast',
    () => activeTabId && toggleBroadcast(activeTabId, activeSessions(activeTabId)),
    !!activeTabId,
  );
  useEffect(() => {
    if (!broadcastTab) return;
    // Computed inline rather than through the helper above: the helper is rebuilt on every
    // render, so listing it as a dependency would run this on every render — and leaving
    // it out would be a lie the linter is right to refuse. `tabGroups` is what changes
    // when a pane opens or closes, which is the only thing that can make the list wrong.
    const sessions = getAllSessions(
      tabGroups.find((t) => t.id === broadcastTab)?.paneTree ?? null,
    ).map((s) => s.id);
    retargetBroadcast(broadcastTab, sessions);
  }, [broadcastTab, tabGroups, retargetBroadcast]);

  // Quick SSH and Unlock modals
  const [showQuickSSH, setShowQuickSSH] = useState(false);
  const [showUnlockModal, setShowUnlockModal] = useState(false);
  const [showVaultPicker, setShowVaultPicker] = useState(false); // multi-vault picker (ADR 0014)
  const [unlockFromPicker, setUnlockFromPicker] = useState(false); // came from the picker → back returns there
  const [removeVault, setRemoveVault] = useState<NativeVault | null>(null); // picker remove/delete target
  const [showCreateVault, setShowCreateVault] = useState(false); // create-vault dialog (any surface triggers it)
  const [abandonNewVault, setAbandonNewVault] = useState(false); // × on a not-yet-set-up new vault
  const [abandonDeleteFile, setAbandonDeleteFile] = useState(true); // its file was just created

  // Collection opened in the main area (ADR 0016): which one + which main view is
  // showing (terminal is kept mounted underneath). Plus the members dialog target
  // and the create-into-collection default for the machine form.
  const [openCollectionId, setOpenCollectionId] = useState<string | null>(null);
  const [openMachineId, setOpenMachineId] = useState<string | null>(null);
  const [mainView, setMainView] = useState<'terminal' | 'collection' | 'machine' | 'agents'>(
    'terminal',
  );

  /**
   * Ctrl+Tab: the next tab in the strip, Ctrl+Shift+Tab the one before, wrapping at the ends.
   *
   * Strip order, not most-recent-first. 0.2.10 shipped the recent order, and with tabs
   * opened left to right its first press went left, which read as the wrong direction.
   */
  const stepTab = (dir: 1 | -1) => {
    const at = tabGroups.findIndex((t) => t.id === activeTabId);
    const next = tabGroups[(Math.max(0, at) + dir + tabGroups.length) % tabGroups.length];
    if (!next) return;
    setActiveTabId(next.id);
    setMainView('terminal');
  };
  useShortcut('tab.next', () => stepTab(1), tabGroups.length > 1);
  useShortcut('tab.previous', () => stepTab(-1), tabGroups.length > 1);
  // Which machine the agent manager is looking at. Lifted out of the view so leaving it
  // and coming back does not throw away a choice — and an answer that cost a round trip
  // is kept by the view itself, keyed by the same id.
  const [agentMachineId, setAgentMachineId] = useState<string | null>(null);
  // The manager is OPENED, like the mock's: a toolbar button opens it and a closable tab
  // appears in the strip. Not a tab that is always there — this view is somewhere people
  // go, and a permanent chip for it would sit next to the terminals all day.
  const [agentsOpen, setAgentsOpen] = useState(false);
  const [membersCollectionId, setMembersCollectionId] = useState<string | null>(null);
  const [boardCollectionId, setBoardCollectionId] = useState<string | null>(null);
  const [formDefaultCollectionId, setFormDefaultCollectionId] = useState<string | null>(null);
  const [formDefaultFolder, setFormDefaultFolder] = useState<string | null>(null);
  const [collectionEdit, setCollectionEdit] = useState<{
    id?: string;
    name?: string;
    color?: string | null;
    hc?: boolean | null;
  } | null>(null);
  const [showNewCollection, setShowNewCollection] = useState(false);
  // When a new collection is created from a root folder's ＋, place it there.
  const [pendingCollectionFolder, setPendingCollectionFolder] = useState<string | null>(null);
  // Collection sub-folder dialog (create top-level / sub-folder / rename) + delete.
  const [folderDialog, setFolderDialog] = useState<{
    collectionId: string;
    parentPath?: string | null;
    renamePath?: string;
    initialName?: string;
    initialColor?: string | null;
  } | null>(null);
  const [deleteSubfolder, setDeleteSubfolder] = useState<{
    collectionId: string;
    path: string;
  } | null>(null);
  // Server session keys (accounts context) for the folder-delete re-tag; null in local.
  const serverKeys = useServerSession();
  // Quick SSH is a server-governed capability: forbidden when a server says so (off by
  // default). In a local vault (not accounts) the user is their own authority → allowed.
  const allowQuickSsh = quickSshAllowed(serverKeys.mode);
  // In a server context terminals run on the server, so the shell is the server's default
  // (no local-shell picker); locally, the user picks their own shell.
  const isServerCtx = !!serverKeys.mode?.accounts;
  // Whether the INSTANCE narrows which shell starts (ADR 0031). A local terminal runs on
  // the client that asked, so on the desktop the shell is this machine's even against an
  // instance; a browser has no machine of its own, so there the instance decides. One
  // function rather than four `isServerCtx` tests — the first pass at ADR 0031 converted
  // two of them and left the toolbar behind.
  // …unless the instance delegates the choice, in which case these are the shells it
  // offers and `serverShell` is this person's pick within them. Empty list ⇒ the
  // instance keeps the decision, which is every server that says nothing.
  const serverShellChoiceList = serverShellChoices(serverKeys.mode);
  const shellOwnership = {
    runsHere: isNativeShell(),
    serverContext: isServerCtx,
    instanceOffers: serverShellChoiceList,
  };
  const theirShell = instanceChoosesShell(shellOwnership);
  /** Whether a terminal of this client's own kind can be opened here at all. */
  const terminalOffered = localTerminalOffered({
    ...shellOwnership,
    instanceAllows: serverKeys.mode?.allowInstanceShell,
  });
  /** Which shell buttons may exist — the same answer their switches use in Settings. */
  const shellButtons = shellControls(shellOwnership);
  const serverShell = effectiveServerShell(serverKeys.mode, settings.defaultShell);
  /**
   * What the "+" beside the tabs offers for one terminal.
   *
   * A machine: the shells Rite looks for, greyed out where absent. A server: the ones it
   * reported, by name — a name is what the request carries there, so the "path" is the
   * name. Empty on a server that keeps the shell to itself, which is why the chevron is
   * absent there without a second condition anywhere.
   */
  const newTerminalShells = theirShell
    ? serverShellChoiceList.map((name) => ({
        name,
        path: name,
        icon: SHELL_CANDIDATES.find((c) => c.name === name)?.icon ?? '🐚',
      }))
    : SHELL_CANDIDATES;
  // The layouts file (docs/LAYOUTS.md). Read here for `startup = true`; the menu
  // beside the tabs reads the same store for the rest.
  // Which toolbar buttons this person keeps. Hiding one hides it and nothing else:
  // the shortcut still fires, and a server's Quick SSH policy still decides.
  const toolbarPrefs = useToolbar();
  const newTabCwd = useLayouts((s) => s.newTabCwd);
  const layoutsFromFile = useLayouts((s) => s.layouts);
  const layoutsLoaded = useLayouts((s) => s.loaded);
  // No workspace to read, no Layouts button: the instance may refuse the feature, or the
  // reader may have turned it off, and a button that can only say "none" is not an answer
  // (ADR 0027).
  const layoutsAvailable = useLayouts((s) => s.available);
  const layoutsError = useLayouts((s) => s.error);
  const layoutsSupport = useLayouts((s) => s.support);
  const layoutsPath = useLayouts((s) => s.path);
  const addLayout = useLayouts((s) => s.addLayout);
  const loadLayouts = useLayouts((s) => s.load);
  // Re-read when the key arrives: on the account support the document is sealed under it,
  // so a load before sign-in found nothing to unseal (ADR 0027).
  useEffect(() => {
    void loadLayouts();
  }, [loadLayouts, serverKeys.userKey]);

  /*
   * The reveal arrow's visibility, read from the pointer rather than from `:hover`.
   *
   * Neither shipped shape worked. A `:hover` reveal cannot be hovered: an element at
   * opacity 0 is still hit-testable, so the arrow sat invisible over the terminal and
   * caught clicks meant for it — which is why it was made permanent, and a permanent
   * arrow covers the output it was meant to stay out of. Reading the pointer needs no
   * element over the terminal at all, and the mock has done it this way for the focus
   * toolbar at the top edge since it existed.
   *
   * Only mounted while the sidebar is closed: there is nothing to reveal otherwise, and a
   * mousemove listener is not free.
   */
  useEffect(() => {
    if (isSidebarOpen) return;
    const onMove = (e: MouseEvent) => {
      // State only on a change: mousemove fires on every pixel, and a setState per pixel
      // re-renders the whole workspace.
      setNearLeftEdge((was) => {
        const near = e.clientX <= REVEAL_EDGE;
        return near === was ? was : near;
      });
    };
    // Leaving the window is the whole difficulty, and only on the LEFT. Go out the top or
    // the right and the last clientX seen is beyond REVEAL_EDGE, so the arrow hides on its
    // own and nothing below is needed. Go out the left and the last clientX is inside the
    // zone, so the state is `true` with no further event coming — the arrow stayed revealed
    // for good. Three listeners rather than one because `mouseleave` on `document` is not
    // delivered on every engine, and the desktop shell is WebKitGTK while the suites drive
    // Chromium: `mouseout` with no `relatedTarget` is the pointer actually crossing out,
    // and `blur` covers the pointer parked at the screen edge while another window takes
    // focus — an unfocused window has nothing to reveal.
    const onLeave = () => setNearLeftEdge(false);
    const onOut = (e: MouseEvent) => {
      if (!e.relatedTarget) setNearLeftEdge(false);
    };
    window.addEventListener('mousemove', onMove);
    document.addEventListener('mouseleave', onLeave);
    document.addEventListener('mouseout', onOut);
    window.addEventListener('blur', onLeave);
    return () => {
      window.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseleave', onLeave);
      document.removeEventListener('mouseout', onOut);
      window.removeEventListener('blur', onLeave);
    };
  }, [isSidebarOpen]);
  const [deleteCollectionTarget, setDeleteCollectionTarget] = useState<{
    id: string;
    name: string;
  } | null>(null);
  // Top-level library folders (ADR 0016 view hierarchy) — the encrypted per-user tree.
  const tree = useLibraryTree();
  const [libraryFolderEdit, setLibraryFolderEdit] = useState<{
    id?: string;
    name?: string;
    color?: string | null;
    parent?: string | null;
  } | null>(null);
  const [moveCollectionTarget, setMoveCollectionTarget] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const [moveMachineTarget, setMoveMachineTarget] = useState<ConnectionInfo | null>(null);
  const [deleteFolderTarget, setDeleteFolderTarget] = useState<{ id: string; name: string } | null>(
    null,
  );

  // Host-key confirmation (strict mode): the pending prompt + the connection that
  // triggered it, so accepting can retry that exact connection.
  const [hostKeyPrompt, setHostKeyPrompt] = useState<HostKeyPrompt | null>(null);
  const [hostKeyBusy, setHostKeyBusy] = useState(false);
  const lastConnectionRef = useRef<ConnectionInfo | null>(null);
  // Pre-connect hook: the connection whose hook is running before we open SSH, and
  // the caller waiting on it. A layout opens several panes in a row and has to know
  // whether each hook passed, so the modal settles a promise instead of calling on.
  const [preconnectPrompt, setPreconnectPrompt] = useState<{
    conn: ConnectionInfo;
    settle: (passed: boolean) => void;
  } | null>(null);
  // Port forwarding: the connection whose forwards panel is open.
  const [forwardTarget, setForwardTarget] = useState<ConnectionInfo | null>(null);

  // Toast notification state
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [toastType, setToastType] = useState<'success' | 'error'>('error');

  // Keyboard-interactive (2FA/PAM) challenge emitted by the backend during connect.
  const [kbdChallenge, setKbdChallenge] = useState<KbdChallenge | null>(null);
  const [kbdBusy, setKbdBusy] = useState(false);
  // The challenge on screen, for the expiry listener, which outlives any one render.
  const kbdShownRef = useRef<string | null>(null);
  useEffect(() => {
    kbdShownRef.current = kbdChallenge?.challengeId ?? null;
  }, [kbdChallenge]);
  // `t` is a new function on every render; the listener reads the latest through this.
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let unlistenExpired: (() => void) | undefined;
    void (async () => {
      unlisten = await transport().listen<KbdChallenge>('ssh:kbd-interactive', (p) =>
        setKbdChallenge(p),
      );
      // The server stopped waiting (two minutes): the dialog closes rather than take a
      // code nothing waits for.
      unlistenExpired = await transport().listen<{ challengeId: string }>(
        'ssh:kbd-interactive-expired',
        (p) => {
          if (kbdShownRef.current !== p.challengeId) return; // answered or replaced
          setKbdChallenge(null);
          setToastType('error');
          setToastMessage(tRef.current('kbd.expired'));
        },
      );
    })();
    return () => {
      unlisten?.();
      unlistenExpired?.();
    };
  }, []);
  const handleKbdSubmit = useCallback(
    async (responses: string[]) => {
      const ch = kbdChallenge;
      if (!ch) return;
      setKbdBusy(true);
      try {
        await Backend.Ssh.kbdInteractiveRespond(ch.challengeId, responses);
      } catch (err) {
        console.error('[kbd-interactive] respond failed:', err);
        // 410: the challenge had ended before the answer reached it.
        if (err instanceof RiteHttpError && err.status === 410) {
          setToastType('error');
          setToastMessage(t('kbd.expired'));
        }
      } finally {
        setKbdBusy(false);
        setKbdChallenge(null);
      }
    },
    [kbdChallenge, t, setToastType, setToastMessage],
  );
  const handleKbdCancel = useCallback(async () => {
    const ch = kbdChallenge;
    setKbdChallenge(null);
    if (ch) {
      try {
        await Backend.Ssh.kbdInteractiveRespond(ch.challengeId, null);
      } catch (err) {
        console.error('[kbd-interactive] cancel failed:', err);
      }
    }
  }, [kbdChallenge]);

  // Surface strict-mode host-key prompts emitted by the backend over the transport.
  useEffect(() => {
    let unlistenUnknown: (() => void) | undefined;
    let unlistenChanged: (() => void) | undefined;
    void (async () => {
      unlistenUnknown = await transport().listen<HostKeyPrompt>('ssh:host-key-unknown', (p) =>
        setHostKeyPrompt({ ...p, changed: false }),
      );
      unlistenChanged = await transport().listen<{
        host: string;
        port: number;
        oldFingerprint: string;
        newFingerprint: string;
      }>('ssh:host-key-changed', (p) =>
        setHostKeyPrompt({
          host: p.host,
          port: p.port,
          fingerprint: p.newFingerprint,
          oldFingerprint: p.oldFingerprint,
          changed: true,
        }),
      );
    })();
    return () => {
      unlistenUnknown?.();
      unlistenChanged?.();
    };
  }, []);

  const [toastAction, setToastAction] = useState<
    { label: string; onClick: () => void } | undefined
  >(undefined);

  // Default shell selector state
  const [showDefaultShellDropdown, setShowDefaultShellDropdown] = useState(false);
  const [defaultShellDropdownPosition, setDefaultShellDropdownPosition] = useState({
    top: 0,
    left: 0,
  });
  const defaultShellButtonRef = useRef<HTMLButtonElement>(null);
  const appbarRef = useRef<HTMLElement>(null);

  // Installed shells state
  const [installedShells, setInstalledShells] = useState<string[]>([]);

  // The shells this picker offers. One list for the whole app (`utils/shells.ts`),
  // which was two lists until they drifted twice — the names and the icons, the
  // last time.
  const shells = SHELL_CANDIDATES;

  // Store Quick SSH connection info for later saving
  const [quickSSHConnections, setQuickSSHConnections] = useState<
    Map<string, QuickSSHConnectionInfo>
  >(new Map());

  // Store pre-fill data for connection form (when saving Quick SSH)
  const [connectionFormPrefill, setConnectionFormPrefill] = useState<QuickSSHConnectionInfo | null>(
    null,
  );

  // Store pending action after unlock
  const [pendingActionAfterUnlock, setPendingActionAfterUnlock] = useState<(() => void) | null>(
    null,
  );

  // Execute pending action after unlock
  useEffect(() => {
    if (!isLocked && pendingActionAfterUnlock) {
      pendingActionAfterUnlock();
      // eslint-disable-next-line react-hooks/set-state-in-effect -- reset the one-shot pending action after running it
      setPendingActionAfterUnlock(null);
    }
  }, [isLocked, pendingActionAfterUnlock]);

  // Load connections on mount (only if unlocked)
  useEffect(() => {
    if (!isLocked) {
      fetchConnections();
    }
  }, [isLocked, fetchConnections]);

  // Load settings on mount
  useEffect(() => {
    fetchSettings();
  }, [fetchSettings]);

  // Check which shells are installed
  const checkInstalledShells = async () => {
    try {
      const allShellPaths = shells.map((s) => s.path);
      const installed = await Backend.Terminal.getInstalledShells(allShellPaths);
      setInstalledShells(installed);
    } catch (error) {
      console.error('[Workspace] Failed to check installed shells:', error);
      // If check fails, assume all shells are installed (backward compatibility)
      setInstalledShells(shells.map((s) => s.path));
    }
  };

  // Re-render when the shell pushes a roster change (ADR 0014) so the picker list stays live —
  // e.g. after deleting/forgetting a vault, without closing and reopening the picker.
  const [, bumpVaults] = useState(0);
  useEffect(() => onVaultsChanged(() => bumpVaults((n) => n + 1)), []);
  // Any surface (header, pill, hub, picker) can ask to create a vault; the one dialog lives here.
  useEffect(() => onCreateVault(() => setShowCreateVault(true)), []);

  // Escape closes the vault picker (a dialog needs a keyboard exit, not only a click-outside).
  useEffect(() => {
    if (!showVaultPicker) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowVaultPicker(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [showVaultPicker]);

  // Focus mode: enter/leave hides the header (terminals fill the screen), optionally collapses the
  // sidebar (opt-in, restored on exit), and asks the shell for real OS fullscreen. Native only.
  const native = isNativeShell();
  const toggleFocus = useCallback(() => {
    const entering = !focusActive;
    setFocusActive(entering);
    if (entering) {
      if (focusAutoCollapse) {
        sidebarBeforeFocusRef.current = isSidebarOpen;
        setIsSidebarOpen(false);
      }
      setNativeFullscreen(true);
    } else {
      setFocusReveal(false);
      if (focusAutoCollapse) setIsSidebarOpen(sidebarBeforeFocusRef.current);
      setNativeFullscreen(false);
    }
  }, [focusActive, focusAutoCollapse, isSidebarOpen, setFocusActive]);

  // F11 toggles focus; Esc exits it. Native shell only — the web UI doesn't offer focus mode.
  useEffect(() => {
    if (!native) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'F11') {
        e.preventDefault();
        toggleFocus();
      } else if (e.key === 'Escape' && focusActive) {
        e.preventDefault();
        toggleFocus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [native, focusActive, toggleFocus]);

  // Hover the top edge to peek the hidden header without leaving focus.
  useEffect(() => {
    if (!focusActive) return;
    const onMove = (e: MouseEvent) => setFocusReveal(e.clientY <= 56);
    document.addEventListener('mousemove', onMove);
    return () => document.removeEventListener('mousemove', onMove);
  }, [focusActive]);

  // A window opened *explicitly* for a vault (kind:'local' — via New/Open-vault) surfaces its
  // unlock/setup at once: the user asked for THAT vault, so prompt for it (SetupScreen on first
  // run, else UnlockScreen). The launch window (kind:'hub') stays base-first (ADR 0014) — the
  // terminal works with no vault, so it never auto-prompts. Runs once on mount; a fresh window's
  // server always starts locked, so no isLocked guard is needed.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- auto-surface the opened vault
    if (isNativeShell() && nativeContext()?.kind === 'local') setShowUnlockModal(true);
  }, []);

  // Close unlock modal when unlocked (success ⇒ show the workspace, not back to the picker).
  useEffect(() => {
    if (!isLocked && showUnlockModal) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- close the unlock modal once the vault is unlocked
      setShowUnlockModal(false);
      setUnlockFromPicker(false);
      // A brand-new vault only joins the roster now that its master password exists
      // (register-after-password, ADR 0014): the shell carried its chosen name as pendingLabel.
      const ctx = nativeContext();
      if (isNativeShell() && ctx?.pendingLabel && ctx.path) {
        sendVaultCommand({ type: 'vault-ready', path: ctx.path, label: ctx.pendingLabel });
      }
      fetchConnections();
    }
  }, [isLocked, showUnlockModal, fetchConnections]);

  // Update default shell dropdown position when it opens
  useEffect(() => {
    if (showDefaultShellDropdown && defaultShellButtonRef.current) {
      const rect = defaultShellButtonRef.current.getBoundingClientRect();
      const dropdownWidth = 300;
      const viewportWidth = window.innerWidth;

      let left = rect.left;
      if (left + dropdownWidth > viewportWidth) {
        left = rect.right - dropdownWidth;
        if (left < 0) {
          left = 8;
        }
      }

      setDefaultShellDropdownPosition({
        top: rect.bottom + 4,
        left: left,
      });
    }
  }, [showDefaultShellDropdown]);

  // Auto-lock timer - monitors user activity and locks after inactivity
  useEffect(() => {
    // Only enable auto-lock if it's enabled and timeout is > 0
    if (!settings.autoLockEnabled || settings.autoLockTimeout <= 0) {
      return;
    }

    let timeoutId: ReturnType<typeof setTimeout>;

    const resetTimer = () => {
      clearTimeout(timeoutId);
      timeoutId = setTimeout(
        () => {
          lock();
        },
        settings.autoLockTimeout * 60 * 1000,
      ); // Convert minutes to milliseconds
    };

    // Start the timer
    resetTimer();

    // Listen for user activity events
    const events = ['mousedown', 'mousemove', 'keydown', 'scroll', 'touchstart', 'click'];
    events.forEach((event) => {
      document.addEventListener(event, resetTimer);
    });

    // Cleanup on unmount or when settings change
    return () => {
      clearTimeout(timeoutId);
      events.forEach((event) => {
        document.removeEventListener(event, resetTimer);
      });
    };
  }, [settings.autoLockEnabled, settings.autoLockTimeout, lock]);

  // Clipboard auto-clear - clears clipboard after copy event
  useEffect(() => {
    if (!settings.clipboardClearEnabled) {
      return;
    }

    let clipboardTimeoutId: ReturnType<typeof setTimeout>;

    const handleCopy = async () => {
      // Clear any existing timer
      clearTimeout(clipboardTimeoutId);

      // Start new timer to clear clipboard
      clipboardTimeoutId = setTimeout(async () => {
        try {
          await navigator.clipboard.writeText('');
        } catch (error) {
          console.error('[Clipboard] Failed to clear clipboard:', error);
        }
      }, settings.clipboardClearTimeout * 1000); // Convert seconds to milliseconds
    };

    // Listen for copy events
    document.addEventListener('copy', handleCopy);

    // Cleanup on unmount or when settings change
    return () => {
      clearTimeout(clipboardTimeoutId);
      document.removeEventListener('copy', handleCopy);
    };
  }, [settings.clipboardClearEnabled, settings.clipboardClearTimeout]);

  // Handle edit connection
  const handleEditConnection = (connection: ConnectionInfo) => {
    setEditingConnection(connection);
    setShowForm(true);
  };

  // Handle delete connection
  const handleDeleteConnection = (connection: ConnectionInfo) => {
    setConnectionToDelete(connection);
    setShowDeleteConfirm(true);
  };

  // Confirm delete
  const confirmDelete = async () => {
    if (connectionToDelete) {
      try {
        await deleteConnection(connectionToDelete.id);
        setShowDeleteConfirm(false);
        setConnectionToDelete(null);
      } catch (error) {
        console.error('Failed to delete connection:', error);
      }
    }
  };

  // Files panes open machines through whichever source this context uses (ADR 0034).
  useEffect(() => {
    const open = conns.openFiles;
    FilesSessions.setOpener(
      open
        ? (id: string) => {
            const c = conns.connections.find((x) => x.id === id);
            if (!c) return Promise.reject(new Error('connection is not available'));
            return open(c);
          }
        : null,
    );
  }, [conns.openFiles, conns.connections]);

  // The machines a files pane's picker offers, and the way a pane changes what it shows.
  useEffect(() => {
    FilesMachines.set(
      conns.connections
        .filter((c) => c.protocol !== 'Local')
        .map((c) => ({
          id: c.id,
          name: c.name,
          username: c.username,
          hostname: c.hostname,
          port: c.port,
          collectionName: c.collectionName,
          color: c.color,
        })),
    );
  }, [conns.connections]);
  useEffect(() => {
    FilesSessions.setSideSetter((paneId, side) =>
      setTabGroups((prev) =>
        prev.map((tab) => {
          const paneTree = updateLeaf(tab.paneTree, paneId, (leaf) =>
            leaf.type === 'files' ? { ...leaf, side, startPath: undefined } : leaf,
          );
          return paneTree === tab.paneTree ? tab : { ...tab, paneTree };
        }),
      ),
    );
    return () => FilesSessions.setSideSetter(null);
  }, []);

  /**
   * The files view (ADR 0034): two panes, each choosing what it shows. On the desktop the
   * left one starts on this computer; in a browser, which has no local side, both pick a
   * machine. From a machine's row, that machine is on the right, already open.
   */
  const handleOpenFiles = (connection?: ConnectionInfo) => {
    const right = createFilesPane(
      connection
        ? { kind: 'remote', connectionId: connection.id, connectionName: connection.name }
        : { kind: 'pick' },
      true,
    );
    const left = createFilesPane(isNativeShell() ? { kind: 'local' } : { kind: 'pick' });
    const newTab: Tab = {
      id: crypto.randomUUID(),
      name: connection ? `${t('files.open')} — ${connection.name}` : t('files.open'),
      paneTree: createSplitPane('horizontal', left, right),
    };
    setTabGroups((prev) => [...prev, newTab]);
    setActiveTabId(newTab.id);
    setMainView('terminal');
  };

  // The palette's way to the files view (ADR 0034); no chord unless one is set.
  useShortcut(
    'files.open',
    () => {
      leavePage();
      handleOpenFiles();
    },
    true,
  );

  // The snippets library, from anywhere: aimed at the active tab's focused pane when it
  // holds a session, and with no Run target otherwise.
  const [snippetsFor, setSnippetsFor] = useState<{
    sessionId: string | null;
    label?: string;
  } | null>(null);
  /** The active tab's focused pane's session: where the library's Run and the palette's
   *  snippet rows type. */
  const focusedSession = (): TerminalSession | null => {
    const tree = tabGroups.find((tab) => tab.id === activeTabId)?.paneTree;
    const leaf = tree ? getFocusedPane(tree) : null;
    return leaf && 'session' in leaf ? leaf.session : null;
  };
  useShortcut(
    'snippets.open',
    () => {
      const session = focusedSession();
      setSnippetsFor({ sessionId: session?.id ?? null, label: session?.connectionName });
    },
    true,
  );

  // Helper function to create a new tab group with a terminal session
  const addTerminalToTree = (session: TerminalSession) => {
    const newPane = createTerminalPane(session, true);

    // Create a new tab group with this terminal
    const newTab: Tab = {
      id: crypto.randomUUID(),
      name: session.connectionName,
      paneTree: newPane,
    };

    setTabGroups((prev) => [...prev, newTab]);
    setActiveTabId(newTab.id);
    // Always surface the terminal that was just opened. A machine dashboard or a
    // collection covers the workspace, and double-clicking a machine row fires the
    // single-click (open dashboard) first — without this the new session would open
    // behind the dashboard and connecting would look like it did nothing.
    setMainView('terminal');
  };

  /**
   * Resume a conversation: one session whose program IS the adapter's resume line.
   *
   * Not `handleRunInPane`. That one opens a shell and hands it a command once the pane
   * can claim it, which is right for `docker logs` and wrong here: ADR 0022 §7.1 makes
   * the resume line the program the channel runs, because a shell discards queued input
   * while it sets the tty up. So the command travels with `connect`, and the pane that
   * holds it is an agent pane — which is what gives it the tool's chip and the one
   * action that belongs to an agent, its conversation id.
   */
  /**
   * The session a resumed conversation runs in: the adapter's resume line as the program.
   *
   * A null machine is THIS computer, and its session is a local PTY running the program —
   * argv rather than a command line, because `execvp` takes it as written and a project
   * path with a space in it is data. The SSH half names the program at the channel for the
   * same reason; only the transport differs. Shared by a resume from the manager and by
   * reopening a closed agent pane.
   */
  const resumeSession = (
    machine: ConnectionInfo | null,
    adapter: ShippedAdapter,
    conversationId: string,
    dir?: string,
  ): Promise<string> =>
    machine
      ? conns.connect(machine, agentResumeCmd(adapter, conversationId, dir))
      : // The argv form takes the directory beside it rather than in it, for the reason
        // `agentResumeArgv` gives: a local PTY passes arguments as written, so a `cd`
        // folded into the line would arrive as an argument to the tool.
        Backend.Terminal.connectLocalProgram(agentResumeArgv(adapter, conversationId), dir);

  const handleResumeAgent = async (
    machine: ConnectionInfo | null,
    adapter: ShippedAdapter,
    conv: DiscoveredConversation,
    /**
     * Where to reopen it, when the manager knows — the live read's `cwd`, or whatever the
     * person corrected it to. Absent is what every resume did before 0.2.10: the channel
     * lands in the home directory and the tool works on whatever is there.
     */
    cwd?: string,
    /** The tab's name, from the conversation's mark. Absent, the tool's. */
    tabName?: string,
  ) => {
    const dir = cwd?.trim() || undefined;
    try {
      const sessionId = await resumeSession(machine, adapter, conv.id, dir);
      const session: TerminalSession = {
        id: sessionId,
        connectionId: machine?.id ?? 'local',
        connectionName: machine?.name ?? adapter.name,
      };
      const pane = createAgentPane(session, {
        toolId: adapter.id,
        toolName: adapter.name,
        conversationId: conv.id,
        // What the listing calls the project — a slug for Claude, so not a title.
        project: conv.project ?? conv.label ?? conv.id,
        // The directory it was REOPENED in when there is one — that is the fact, and it
        // outranks the slug. Otherwise only when the path says it: Grok's decodes
        // exactly, Claude's slug does not.
        cwd: dir ?? (conv.project?.startsWith('/') ? conv.project : undefined),
        // Absent means this computer, which needs no name on screen.
        machine: machine?.name,
      });
      const tab: Tab = {
        id: crypto.randomUUID(),
        name: tabName || adapter.name,
        paneTree: pane,
      };
      setTabGroups((prev) => [...prev, tab]);
      setActiveTabId(tab.id);
      // The manager covers the workspace, so the pane it just opened would be behind it.
      setMainView('terminal');
    } catch (error) {
      const msg =
        typeof error === 'string'
          ? error
          : error instanceof Error
            ? error.message
            : t('ws.errConnect');
      if (msg === 'cancelled' || msg.includes('Disconnect')) return;
      setToastType('error');
      setToastMessage(msg);
    }
  };

  /**
   * Start a conversation: the same pane as a resumed one, with nothing to resume.
   *
   * ONE PATH FOR BOTH, which is why this is forty lines and not a second feature. A new
   * conversation is the tool run with no arguments in a directory — the pane, the chip,
   * the tab and the local-versus-SSH split are all the resume path's, so only the command
   * differs. What a listing cannot give it gives here instead: the working directory is
   * the one thing the person named, so the pane header carries it rather than guessing.
   */
  /**
   * Every label word on offer, each marked with where it comes from.
   *
   * ONE COMPUTATION FOR BOTH DIALOGS, so a word offered on a machine and a word offered on
   * a collection cannot come from two different unions. Two sources today — what the
   * collections DECLARE, and what is already in use — and the instance's public list joins
   * them when it exists, without either dialog changing.
   *
   * `offersFrom` keeps the first spelling it sees, so the declared list is read first: a
   * word a collection agreed on is offered the way the collection wrote it, not the way
   * somebody happened to type it on a machine afterwards.
   */
  /**
   * A WORD IS A WORD, WHEREVER IT WAS LAST USED.
   *
   * The marks document is read here and not only in the agent manager, because the
   * vocabulary offered on a MACHINE and the vocabulary offered on a CONVERSATION were two
   * separate pools: a word put on a machine was never offered on a conversation, and the
   * reverse. The scope decides WHO MAY READ a word; it has never decided what the word
   * may be put on, and splitting the offers by the kind of thing being labelled made the
   * picker forget half of what this person already uses.
   */
  /**
   * WHETHER THERE IS A KEY, which both documents below are read with — and read AGAIN
   * whenever the answer changes.
   *
   * Reading once was the bug. The workspace renders before any vault is open
   * (base-first, ADR 0014), so these two were fetched with no key, cached their refusal
   * as `loaded`, and nothing re-read them when the vault opened a moment later. The
   * screen then behaved for the rest of the session as though there were no vault: the
   * agent manager offered no way to name anything, and the picker had no words — on a
   * window whose vault was wide open. Found by the owner, on the build I handed him.
   *
   * Keyed on a boolean rather than on a counter, so it fires twice in a session rather
   * than on every render: once at mount, once when a vault opens or shuts. A lock is the
   * same event in the other direction and must also re-read — what was unsealed has to
   * leave the screen with the key that opened it.
   */
  const hasKey = conns.isServerContext === true ? !!serverKeys.userKey : !isLocked && !isFirstRun;

  const marks = useMarks((st) => st.marks);
  const loadMarks = useMarks((st) => st.load);
  useEffect(() => {
    void loadMarks();
  }, [loadMarks, hasKey]);

  const instanceWords = useInstanceLabels((st) => st.words);
  const loadInstanceWords = useInstanceLabels((st) => st.load);
  useEffect(() => {
    void loadInstanceWords();
  }, [loadInstanceWords, hasKey]);

  /**
   * Every word that has been DECLARED with a colour, nearest scope first.
   *
   * What a chip resolves its colour against, anywhere a label is drawn. Without it `pci`
   * would be the chosen red in the editor that declared it and the derived colour on every
   * card — which is the one thing choosing a colour is for.
   *
   * The collections come first, because the narrower scope is the more specific statement:
   * a collection that declared `pci` green means it for its own machines.
   */
  const declaredWords = useMemo(
    () => [
      ...(conns.collections ?? []).flatMap((c) =>
        (c.labels ?? []).map((w) => (typeof w === 'string' ? { label: w } : w)),
      ),
      ...instanceWords,
    ],
    [conns.collections, instanceWords],
  );

  /** The collection whose own vocabulary is open, or null. */
  const [labelsCollection, setLabelsCollection] = useState<string | null>(null);

  // AND ESCAPE CLOSES IT, which is the other half of taking the key away from the machine
  // form underneath: a dialog that ignores Escape while the layer below acts on it is how
  // a half-filled form got thrown away. Topmost layer, so this one runs and the form's
  // stands down (`escapeDisabled` on `<ConnectionForm>`).
  useEffect(() => {
    if (labelsCollection === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setLabelsCollection(null);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [labelsCollection]);

  /**
   * The one scope the collection dialog writes: that collection's own words.
   *
   * One target, so the manager draws no selector — the surface already said which
   * collection, which is the job a selector was doing badly.
   */
  const collectionLabelTargets: LabelTarget[] = useMemo(() => {
    const col = (conns.collections ?? []).find((c) => c.id === labelsCollection);
    if (!col) return [];
    return [
      {
        id: col.id,
        name: col.name,
        words: acceptedVocab(col.labels ?? []),
        save: conns.renameCollection
          ? async (words: VocabWord[]) => {
              // A vocabulary write is a HEADER write, so the name, the colour and the
              // opt-out go back as they stand: the core merges what it is given and keeps
              // what it is not, and a stale name here would rename the collection.
              await conns.renameCollection!(
                col.id,
                col.name,
                col.color ?? null,
                col.hc ?? null,
                formatVocab(words),
              );
              await fetchConnections();
            }
          : undefined,
      },
    ];
  }, [conns, labelsCollection, fetchConnections]);

  const labelOffers = useMemo(
    () => [
      // INHERITANCE RUNS ONE WAY: the instance's words are offered inside every
      // collection, and a collection's own never travel up. Offered first, because
      // `offersFrom` keeps the first spelling it sees — a word declared for the whole
      // instance is offered the way it was declared.
      ...offersFrom([instanceWords], 'instance'),
      ...offersFrom(
        [
          ...(conns.collections ?? []).map((c) => c.labels),
          ...conns.connections.map((c) => c.labels),
        ],
        'collection',
      ).filter((o) => !instanceWords.some((w) => w.label.toLowerCase() === o.label.toLowerCase())),
      // AND THE WORDS ON CONVERSATIONS, which live in the marks document. Offering one on
      // a machine puts it in that collection's sealed item, where its members can read it
      // — the same thing typing it there would do, and the field always accepted any
      // word, so this adds a click rather than an exposure.
      ...offersFrom([marks.flatMap((m) => m.labels ?? [])], 'personal'),
    ],
    [instanceWords, conns.collections, conns.connections, marks],
  );

  /**
   * WHERE A WORD IS DECLARED for the machine a conversation was read on.
   *
   * The shell answers it because it holds the collections and owns the dialog. Three
   * cases, and the third is why this returns a shape rather than a callback:
   *
   *   - a machine in a collection this person may write → that collection's own
   *     vocabulary, opened ABOVE the mark dialog, which keeps every character typed in it;
   *   - a machine in a collection they may only read → the name, and no way in: a link
   *     that leads to a refusal is what the picker's create action was;
   *   - this machine, which is in no collection → the vault's own list, in Settings. A
   *     page, not a dialog, so reaching it would throw the dialog away: a sentence.
   *
   * AND TWICE IT SAYS NOTHING AT ALL, because a pointer is worth less than silence when it
   * is wrong. `Settings → Labels` is drawn from a rail entry marked `local` and `vault`
   * (`Settings.tsx`), so in a SERVER context that page does not exist — the words there
   * belong to the instance and are administered from the instance panel, by somebody who
   * may not be this person. And a collection id that matches nothing yet means the list
   * has not arrived, not that the machine has no collection: naming Settings on the first
   * render would be a sentence that changes once the fetch lands.
   */
  const declareFor = useCallback(
    (machineId: string) => {
      const machine = conns.connections.find((c) => c.id === machineId);
      const collection = machine?.collectionId
        ? (conns.collections ?? []).find((c) => c.id === machine.collectionId)
        : undefined;
      // Not yet loaded — say nothing rather than something that will change.
      if (machine?.collectionId && !collection) return undefined;
      if (!collection) {
        return conns.isServerContext === true ? undefined : { where: t('labels.settingsPlace') };
      }
      const writable = (conns.writableCollections ?? []).some((c) => c.id === collection.id);
      return {
        where: collection.name,
        open: writable ? () => setLabelsCollection(collection.id) : undefined,
      };
    },
    [conns.connections, conns.collections, conns.writableCollections, conns.isServerContext, t],
  );

  /** The last segment of a path, which is what a tab holding one file should be called. */
  const fileName = (path: string) => path.split('/').filter(Boolean).pop() ?? path;

  /**
   * Open one of the files the context panel named, in a pane on that machine.
   *
   * THE WHOLE EDITING STORY (ADR 0022 §6). Rite reads skills, commands and hooks and
   * never writes them; a person who wants to change one does it the way they already
   * would, in their own editor, under the account they already use there. A plain
   * terminal pane, not an agent pane: what runs in it is an editor and the pane should
   * not claim a conversation it does not have.
   */
  const handleOpenAgentFile = async (machine: ConnectionInfo | null, path: string) => {
    const cmd = agentOpenFileCmd(path);
    if (!cmd) return;
    try {
      const sessionId = machine
        ? await conns.connect(machine, cmd)
        : // Through a shell, because `$EDITOR` is the shell's to expand and only that
          // machine knows what it is set to.
          await Backend.Terminal.connectLocalProgram(['sh', '-lc', cmd], NEW_TAB_CWD_HOME);
      const session: TerminalSession = {
        id: sessionId,
        connectionId: machine?.id ?? 'local',
        connectionName: machine?.name ?? fileName(path),
      };
      const tab: Tab = {
        id: crypto.randomUUID(),
        // Named by the FILE, since that is what the pane is for.
        name: fileName(path),
        paneTree: createTerminalPane(session, true),
      };
      setTabGroups((prev) => [...prev, tab]);
      setActiveTabId(tab.id);
      setMainView('terminal');
    } catch (error) {
      setToastType('error');
      setToastMessage(error instanceof Error ? error.message : String(error));
    }
  };

  const handleNewAgent = async (
    machine: ConnectionInfo | null,
    adapter: ShippedAdapter,
    cwd: string,
  ) => {
    try {
      const sessionId = machine
        ? await conns.connect(machine, agentStartCmd(adapter, cwd))
        : // `home` and not an empty string: the word is resolved on the machine the shell
          // starts on, which is the only side that knows where that is.
          await Backend.Terminal.connectLocalProgram(
            agentStartArgv(adapter),
            cwd || NEW_TAB_CWD_HOME,
          );
      const session: TerminalSession = {
        id: sessionId,
        connectionId: machine?.id ?? 'local',
        connectionName: machine?.name ?? adapter.name,
      };
      const pane = createAgentPane(session, {
        toolId: adapter.id,
        toolName: adapter.name,
        // No conversation id, because the tool has not written one yet: it is minted
        // inside the session, and a handle invented here would name nothing. The pane
        // shows the tool and the directory until the next probe finds the transcript.
        conversationId: '',
        // The directory is what this is about, so it is what the tab is called.
        project: cwd || adapter.name,
        cwd: cwd || undefined,
        machine: machine?.name,
      });
      const tab: Tab = { id: crypto.randomUUID(), name: adapter.name, paneTree: pane };
      setTabGroups((prev) => [...prev, tab]);
      setActiveTabId(tab.id);
      setMainView('terminal');
    } catch (error) {
      const msg =
        typeof error === 'string'
          ? error
          : error instanceof Error
            ? error.message
            : t('ws.errConnect');
      if (msg === 'cancelled' || msg.includes('Disconnect')) return;
      setToastType('error');
      setToastMessage(msg);
    }
  };

  /**
   * Run a machine's pre-connect hook, and say whether the connection may proceed.
   *
   * A machine with no hook passes without a modal. `gate` remembers what a hook
   * already answered during one layout, so four panes on one host ask once — and if
   * the hook failed, all four fall back rather than each asking again.
   */
  const runPreconnect = async (
    connection: ConnectionInfo,
    gate?: Map<string, boolean>,
  ): Promise<boolean> => {
    if (!connection.preconnect?.trim()) return true;
    const remembered = gate?.get(connection.id);
    if (remembered !== undefined) return remembered;
    const passed = await new Promise<boolean>((settle) =>
      setPreconnectPrompt({ conn: connection, settle }),
    );
    gate?.set(connection.id, passed);
    return passed;
  };

  // Handle connect - open terminal (allows multiple tabs for same connection).
  // A pre-connect hook (a local command — VPN up, SSO refresh) runs first in a
  // modal; the connection only proceeds when it exits 0.
  const handleConnect = async (connection: ConnectionInfo) => {
    if (!(await runPreconnect(connection))) return;
    // A machine declared SFTP is a place for files, not a shell: opening it opens the
    // files view on it (ADR 0034). Its hook ran first, as for any other way in.
    if (connection.protocol.toLowerCase() === 'sftp') {
      handleOpenFiles(connection);
      return;
    }
    await doConnect(connection);
  };

  const doConnect = async (connection: ConnectionInfo) => {
    // Remember the attempt so an accepted host-key prompt can retry it.
    lastConnectionRef.current = connection;

    try {
      // Open a session for this connection via the context's source (local =
      // server-decrypts; accounts = browser-decrypts → server-execute).
      const sessionId = await conns.connect(connection);

      // Create terminal session with backend session ID
      const session: TerminalSession = {
        id: sessionId,
        connectionId: connection.id,
        connectionName: connection.name,
      };

      addTerminalToTree(session);
    } catch (error) {
      console.error('[Workspace] Failed to connect to terminal:', error);
      let errorMsg =
        typeof error === 'string'
          ? error
          : error instanceof Error
            ? error.message
            : t('ws.errConnect');

      // Strict-mode host-key rejection ("Disconnected"): the backend also emits
      // ssh:host-key-unknown, which opens the confirmation modal — don't also toast.
      if (errorMsg.includes('Disconnect')) {
        return;
      }

      // Improve error message for authentication failures (likely empty password)
      if (errorMsg.includes('Authentication failed') || errorMsg.includes('authentication')) {
        errorMsg = `Authentication failed - Configuration is incomplete`;

        // Add action button to open edit form
        setToastAction({
          label: t('ws.editConfig'),
          onClick: () => handleEditConnection(connection),
        });
      } else {
        setToastAction(undefined);
      }

      setToastType('error');
      setToastMessage(errorMsg);
    }
  };

  // Open a terminal pane for a machine and run a command in it (dashboard actions:
  // exec into a container, tail logs/journal, restart a unit). The user sees it run
  // and stays in control — nothing executes silently. Switches to the terminal view.
  const handleRunInPane = async (connection: ConnectionInfo, command: string) => {
    try {
      const sessionId = await conns.connect(connection);
      // The pane runs it once its session is readable, rather than this guessing when
      // that is: the backend buffers a session's first output until the pane claims
      // it, and a shell discards queued input while it sets the tty up, so a timer
      // here loses the command outright instead of merely running it late.
      addTerminalToTree({
        id: sessionId,
        connectionId: connection.id,
        connectionName: connection.name,
        initialCommand: command,
      });
    } catch (error) {
      const msg =
        typeof error === 'string'
          ? error
          : error instanceof Error
            ? error.message
            : t('ws.errConnect');
      if (msg.includes('Disconnect')) return; // host-key modal handles it
      setToastType('error');
      setToastMessage(msg);
    }
  };

  // Trust the pending host key, then retry the connection that triggered it.
  const handleAcceptHostKey = async () => {
    if (!hostKeyPrompt) return;
    setHostKeyBusy(true);
    try {
      const { host, port } = hostKeyPrompt;
      const other = await Backend.Ssh.acceptHostKey(host, port, hostKeyPrompt.fingerprint);
      if (other) {
        // Another key is on hold since the dialog opened: nothing was trusted, and the one
        // on hold is shown in its place.
        setHostKeyPrompt({ host, port, ...other, changed: false, moved: true });
        return;
      }
      setHostKeyPrompt(null);
      // Whatever was waiting on this key retries: a files pane listens for this (ADR 0034).
      window.dispatchEvent(new CustomEvent('rite-host-key-accepted', { detail: { host, port } }));
      const last = lastConnectionRef.current;
      // The terminal retries only if the prompt was its own. A files pane raises the same
      // prompt, and retrying the last terminal connection then opened a terminal nobody
      // asked for — on another machine, if that is where the last one went.
      if (last && last.hostname === host && last.port === port) {
        // Pre-connect already ran before the host-key prompt — go straight to SSH.
        await doConnect(last);
      }
    } catch (error) {
      console.error('[Workspace] Failed to accept host key:', error);
      setToastType('error');
      setToastMessage('Failed to trust host key');
    } finally {
      setHostKeyBusy(false);
    }
  };

  // Dismiss the prompt (drop the pending key unless it was a changed-key alert).
  const handleRejectHostKey = async () => {
    if (!hostKeyPrompt) return;
    setHostKeyBusy(true);
    try {
      if (!hostKeyPrompt.changed) {
        await Backend.Ssh.rejectHostKey(hostKeyPrompt.host, hostKeyPrompt.port);
      }
    } catch (error) {
      console.error('[Workspace] Failed to reject host key:', error);
    } finally {
      setHostKeyPrompt(null);
      setHostKeyBusy(false);
    }
  };

  // Handle new local terminal
  const handleNewLocalTerminal = async (shell?: string) => {
    // Whose shell this is follows WHO RUNS IT, not which context is active (ADR 0031).
    // The rule itself is in `utils/localShellSource.ts`, pure and covered by
    // `e2e/local-shell-source-check.mjs` — its discriminator is a global the wry shell
    // injects, which no browser suite can see, so a rule written inline here would ship
    // its desktop arm untested.
    const sent = shellToStart({
      runsHere: isNativeShell(),
      serverContext: isServerCtx,
      asked: shell,
      localDefault: settings.defaultShell,
      instanceDefault: serverShell,
      instanceOffers: serverShellChoiceList,
    });
    // What the pane is labelled with: whatever will actually start, falling back to the
    // name the receiving end would apply.
    const shellToUse = sent ?? serverShell ?? settings.defaultShell;

    // Where it starts. The rule is in `utils/newTabCwd.ts` for the same reason as the
    // shell's: its discriminator is the native shell, which no browser suite can see.
    const standing = getFocusedPane(
      tabGroups.find((tab) => tab.id === activeTabId)?.paneTree ?? null,
    );
    // Only a local pane has a directory on THIS machine. A focused SSH pane is standing on
    // another computer, so there is nothing here to follow and the home directory answers
    // instead — the same as no pane at all. Passing its id would have the server find no
    // local session and start the shell wherever Rite stands, which is nobody's directory.
    const standingSession = standing && 'session' in standing ? standing.session : undefined;
    const following = standingSession?.connectionId === 'local' ? standingSession.id : undefined;
    const start = newTabCwdStart({
      asked: newTabCwd,
      runsHere: isNativeShell(),
      from: following,
    });

    try {
      const sessionId = await Backend.Terminal.connectLocalTerminal(sent, start);

      // Create terminal session
      const shellName = shellToUse.split('/').pop() || 'shell';
      const session: TerminalSession = {
        id: sessionId,
        connectionId: 'local',
        connectionName: `Local Terminal (${shellName})`,
      };

      addTerminalToTree(session);
    } catch (error) {
      console.error('[Workspace] Failed to create local terminal:', error);
      // Show error message with toast
      const errorMsg = typeof error === 'string' ? error : t('ws.errLocalTerm');
      setToastType('error');
      setToastMessage(errorMsg);
    }
  };

  // Handle Quick SSH connected
  const handleQuickSSHConnected = (sessionId: string, connectionInfo: QuickSSHConnectionInfo) => {
    // Store connection info for potential saving later
    setQuickSSHConnections(new Map(quickSSHConnections).set(sessionId, connectionInfo));

    // Create terminal session with special quick-connect ID
    const session: TerminalSession = {
      id: sessionId,
      connectionId: `quick-${sessionId}`, // Special ID for quick connects
      connectionName: '⚡ Quick SSH',
    };

    addTerminalToTree(session);
  };

  // Handle split pane
  /**
   * Split a pane, optionally running something in the new one.
   *
   * With no preset this is the plain divider the button has always been — and that
   * stays the button, because a plain split is what most people want from a divider.
   * With one, the new pane is still an ordinary terminal: the command rides on the
   * session and the pane runs it once it is readable, so a preset adds a name and a
   * first command and nothing else.
   */
  /**
   * The session a split should open, from what was asked for.
   *
   * A layout may name a machine, and this computer may not be able to open it:
   * renamed, a locked vault whose names cannot even be read, or a file written on
   * another computer. None of those cancel the pane — it opens as a plain shell and
   * carries a `note` saying what was asked for, because a layout that silently drops
   * a pane costs you the workspace you asked for and tells you nothing.
   *
   * `localSession` is that fallback, and is also the plain split — one function, so a
   * pane that fell back is built exactly like a pane that was asked for.
   */
  const localSession = async (
    target?: SplitTarget,
    note?: string,
    /**
     * Open in the same directory as this session's shell.
     *
     * Only a split passes one, and a split always does: "leave me where I was" is
     * unambiguous for a division of a pane, which is why it needs no setting. A new tab
     * follows the standing pane too unless `[terminal] newTabCwd` names a path
     * (`handleNewLocalTerminal`), and a duplicate and a layout's panes still start where a
     * shell would — a declared workspace says what it wants, and a standing preference is
     * not it.
     *
     * The server reads the directory itself and refuses a session the caller does not own.
     */
    inheritCwdFrom?: string,
  ): Promise<TerminalSession> => {
    // The same rule as the "+" (`handleNewLocalTerminal`): a browser on an instance names
    // what the instance offers, anything else runs here and names this machine's shell.
    // Keyed on the context alone, a desktop in a server context sent the instance's
    // `defaultShell` to its own `/api/terminal/local`, which spawned that path here.
    const sent = shellToStart({
      runsHere: isNativeShell(),
      serverContext: isServerCtx,
      localDefault: settings.defaultShell,
      instanceDefault: serverShell,
      instanceOffers: serverShellChoiceList,
    });
    const shellToUse = sent ?? serverShell ?? settings.defaultShell;
    const sessionId = await Backend.Terminal.connectLocalTerminal(sent, { inheritCwdFrom });
    const shellName = shellToUse.split('/').pop() || 'shell';
    return {
      id: sessionId,
      connectionId: 'local',
      connectionName: target?.name || `Local Terminal (${shellName})`,
      // Run by the pane once its session is readable — see TerminalSession.
      initialCommand: target?.command || undefined,
      note,
    };
  };

  const sessionForTarget = async (
    target?: SplitTarget,
    gate?: Map<string, boolean>,
    inheritCwdFrom?: string,
  ): Promise<TerminalSession> => {
    const machine = target?.machine?.trim();
    // Only the local path can inherit a directory. A machine's working directory is on
    // another computer, and the fallbacks below are a plain shell standing in for a
    // machine that could not be opened — starting that somewhere else because of where an
    // unrelated pane happened to be would be noise, not a convenience.
    if (!machine) return localSession(target, undefined, inheritCwdFrom);

    // A locked vault is not a wrong name: the names are encrypted, so there is
    // nothing to compare against, and saying so is the honest message.
    if (isLocked) return localSession(target, t('layouts.fellBackLocked', { machine }));

    const connection = (conns.connections ?? []).find((c) => c.name === machine);
    if (!connection) return localSession(target, t('layouts.fellBackMissing', { machine }));

    // The hook belongs to the machine, so every way of opening it owes it the same
    // gate — a host behind a VPN used to open on a click and fail from a layout.
    if (!(await runPreconnect(connection, gate)))
      return localSession(target, t('layouts.fellBackPreconnect', { machine }));

    const sessionId = await conns.connect(connection);
    return {
      id: sessionId,
      connectionId: connection.id,
      connectionName: target?.name?.trim() || connection.name,
      initialCommand: target?.command || undefined,
    };
  };

  const handleSplitPane = async (
    paneId: string,
    direction: SplitDirection,
    target?: SplitTarget,
  ) => {
    if (!activeTabId) return;

    try {
      // The pane being cut, so its shell's directory is where the new one opens. A
      // terminal multiplexer does this and it is the whole of the "working directory per
      // tab" item: splitting leaves you where you were.
      const cutPane = getAllPanes(
        tabGroups.find((t) => t.id === activeTabId)?.paneTree ?? null,
      ).find((pane) => pane.id === paneId);
      // A files pane splits into another files pane, waiting for its source: one tab can
      // hold this computer on one side and several machines on the other.
      if (cutPane?.type === 'files' && !target) {
        const pane = createFilesPane({ kind: 'pick' });
        setTabGroups((prev) =>
          prev.map((tab) =>
            tab.id === activeTabId
              ? {
                  ...tab,
                  paneTree: splitPane(tab.paneTree, paneId, direction, { pane }),
                  // A split ends a zoom: the new pane lands in the layout, and the layout
                  // is what has to be on screen for it to be seen.
                  zoomedPaneId: undefined,
                }
              : tab,
          ),
        );
        return;
      }
      // The session is named whatever it is, local or SSH, and the SERVER decides whether
      // it can answer: `local_cwd` matches on a local session and returns nothing for
      // anything else. A matching check here would be the same rule in two places — and
      // the one that cannot be skipped is the server's, because it is the side that can
      // read a directory at all.
      const newSession = await sessionForTarget(
        target,
        undefined,
        cutPane && 'session' in cutPane ? cutPane.session.id : undefined,
      );

      // Split the pane in the active tab's tree
      setTabGroups((prev) =>
        prev.map((tab) => {
          if (tab.id === activeTabId) {
            const newTree = splitPane(tab.paneTree, paneId, direction, newSession);
            return { ...tab, paneTree: newTree, zoomedPaneId: undefined };
          }
          return tab;
        }),
      );
    } catch (error) {
      console.error('[Workspace] Failed to split pane:', error);
      const errorMsg = typeof error === 'string' ? error : t('ws.errSplitTerm');
      setToastType('error');
      setToastMessage(errorMsg);
    }
  };

  /**
   * Open a layout: its own tabs, arranged as its file says (ADR 0023).
   *
   * A layout opens tabs rather than splitting whatever is on screen, so an eight-pane
   * file produces exactly eight panes and `startup` can be honoured before anything
   * else exists. `planLayout` turns the file into cuts; this applies them.
   *
   * Panes are tracked by the session they opened, because `splitPane` mints the new
   * node's id internally — and the pane being cut keeps its id, which is what lets a
   * later step anchor to a pane placed earlier.
   */
  const handleApplyLayout = async (layout: Layout) => {
    await openPlans(planLayout(layout), layout.name);
  };

  /**
   * Open a set of tab plans: the panes they name, arranged by the cuts they list.
   *
   * Lifted out of `handleApplyLayout` so duplicating a tab goes through the same code.
   * A duplicate IS a plan — `planFromTree` reads a live tree into one — so the only
   * alternative was a second tree-walker that would drift from this one. Rebuilding an
   * arrangement is subtle enough that having one implementation of it matters more than
   * the two callers looking different.
   */
  /**
   * What a files pane of a plan shows: the machine it names — its hook run once per
   * machine for the whole plan, as for a terminal — or this computer. A machine that is
   * not in the library, or whose hook says no, leaves the pane open and waiting for a
   * source rather than failing the arrangement.
   */
  const filesSideFor = async (p: LayoutPane, gate: Map<string, boolean>): Promise<FilesSide> => {
    if (p.pick) return { kind: 'pick' };
    const machine = p.machine?.trim();
    if (!machine) return isNativeShell() ? { kind: 'local' } : { kind: 'pick' };
    const connection = conns.connections.find((c) => c.name === machine);
    if (!connection || !(await runPreconnect(connection, gate))) return { kind: 'pick' };
    return { kind: 'remote', connectionId: connection.id, connectionName: connection.name };
  };

  const openPlans = async (plans: TabPlan[], fallbackName: string) => {
    // One hook per machine for the whole run, however many panes name it.
    const gate = new Map<string, boolean>();
    const opened: Tab[] = [];

    for (const plan of plans) {
      const sessionFor = async (index: number): Promise<TerminalSession> => {
        try {
          return await sessionForTarget(plan.panes[index], gate);
        } catch (error) {
          // A machine that refuses costs this pane's content, never the arrangement:
          // the pane opens as a plain shell carrying why (ADR 0023 §5).
          const why =
            typeof error === 'string' ? error : error instanceof Error ? error.message : '';
          const machine = plan.panes[index].machine?.trim();
          return localSession(
            plan.panes[index],
            machine ? t('layouts.fellBackFailed', { machine, why }) : why,
          );
        }
      };

      // The pane a plan asks for: a terminal on its session, or a file browser on its side.
      const leafFor = async (index: number): Promise<LeafPaneNode> => {
        const p = plan.panes[index];
        if (p.kind === 'files') return createFilesPane(await filesSideFor(p, gate), false, p.path);
        return createTerminalPane(await sessionFor(index));
      };

      let tree = { ...(await leafFor(0)), isFocused: true } as AnyPaneNode;
      const paneIds = new Map<number, string>([[0, tree.id]]);

      for (const step of plan.steps) {
        const anchorId = paneIds.get(step.anchor);
        if (!anchorId) continue;
        const pane = await leafFor(step.pane);
        const grown = splitPane(
          tree,
          anchorId,
          step.direction,
          { pane },
          {
            before: step.before,
            ratio: step.ratio,
          },
        );
        if (!grown) continue;
        tree = grown;
        paneIds.set(step.pane, pane.id);
      }

      opened.push({ id: crypto.randomUUID(), name: plan.tab ?? fallbackName, paneTree: tree });
    }

    if (opened.length === 0) return;
    setTabGroups((prev) => [...prev, ...opened]);
    setActiveTabId(opened[0].id);
    // These are terminals; a dashboard or a collection covering the workspace would
    // hide every one of them.
    setMainView('terminal');
  };

  /**
   * Duplicate a tab: the same arrangement, against the same targets, with fresh sessions.
   *
   * Not a copy, and the menu label says so. A pane holds a live session — an SSH
   * connection, a PTY with a shell's history and whatever is running in it — and none of
   * that is a value that can be cloned. What can be rebuilt is the shape and the targets,
   * which is exactly what a layout is, so this reads the live tree into a plan and hands
   * it to the opener layouts use.
   *
   * A machine that cannot be reached gets the same treatment it gets from a layout: the
   * pane opens as a plain shell carrying why (ADR 0023 §5). The arrangement survives even
   * when a target does not.
   */
  const handleDuplicateTab = async (tabId: string) => {
    const tab = tabGroups.find((t) => t.id === tabId);
    if (!tab || !tab.paneTree) return;
    // A machine by the library's name for its connection, not by the pane's header: a
    // layout may have called the pane "api", and no machine is called that. The header
    // stays the fallback for a connection the library no longer holds.
    const machineOf = (id: string, header: string) =>
      (conns.connections ?? []).find((c) => c.id === id)?.name ?? header;
    await openPlans([planFromTree(tab.paneTree, tab.name, { machineOf })], tab.name);
  };

  /** Close every tab but this one. The strip asks first; this does the closing. */
  const handleCloseOtherTabs = async (keepId: string) => {
    // Snapshotted before the first close: `handleCloseTab` edits `tabGroups`, and
    // iterating the live list while it shrinks skips tabs.
    const doomed = tabGroups.filter((t) => t.id !== keepId).map((t) => t.id);
    // One at a time, because each close disposes its own panes and a failure on one tab
    // must not take the rest of the loop with it.
    for (const id of doomed) await handleCloseTab(id);
    setActiveTabId(keepId);
  };

  /**
   * Save what is on screen as a layout: the active tab, or every tab, read into plans by
   * `planFromTree` and written by `layoutFromPlans` into the document the editor saves —
   * a file on this computer, or the account's sealed copy (ADR 0027).
   *
   * Machines are named as the library names them, not by a pane's header, which a layout
   * may have renamed. A Quick SSH pane is not in the library, so it is written as a plain
   * shell and the dialog says so. No command is written: a pane's first command already
   * ran, and a layout that replayed it would run it again at every launch.
   */
  const [savingLayout, setSavingLayout] = useState(false);
  const savableTabs = tabGroups.filter((tab) => tab.paneTree);
  const activeSavable = savableTabs.find((tab) => tab.id === activeTabId);
  useShortcut(
    'layouts.saveCurrent',
    () => setSavingLayout(true),
    layoutsAvailable && !layoutsError && !!activeSavable,
  );
  useShortcut(
    'layouts.launch',
    () => setPaletteOpen('layouts'),
    layoutsAvailable && layoutsFromFile.length > 0,
  );
  const tabsToSave = (everyTab: boolean) =>
    everyTab ? savableTabs : activeSavable ? [activeSavable] : [];
  const quickPanes = (everyTab: boolean) =>
    tabsToSave(everyTab).reduce(
      (n, tab) => n + getAllPanes(tab.paneTree).filter((p) => isQuickSsh(p)).length,
      0,
    );
  const handleSaveLayout = async (name: string, everyTab: boolean) => {
    const machineOf = (id: string, header: string) =>
      isQuickConnection(id)
        ? undefined
        : ((conns.connections ?? []).find((c) => c.id === id)?.name ?? header);
    const plans = tabsToSave(everyTab).flatMap((tab) =>
      tab.paneTree ? [planFromTree(tab.paneTree, tab.name, { machineOf, headers: true })] : [],
    );
    if (plans.length === 0) return;
    try {
      const refused = await addLayout(layoutFromPlans(name, plans));
      if (refused) throw new Error(refused.message);
      setSavingLayout(false);
      setToastType('success');
      setToastMessage(t('layouts.savedAs', { name }));
    } catch (error) {
      setToastType('error');
      setToastMessage(
        t('layouts.saveFailed', { error: error instanceof Error ? error.message : String(error) }),
      );
    }
  };

  /**
   * The layouts marked `startup = true` open themselves, once, as soon as the file
   * has been read.
   *
   * They no longer wait for a tab to exist: a layout opens its own tabs, so waiting
   * for one would mean never opening on a fresh start, which is the only moment a
   * startup layout is for.
   *
   * Once per run, not once per render and not once per context: a guard ref rather
   * than a dependency list, because the layouts arrive asynchronously. Switching vault
   * re-mounts this workspace, which is the one case where opening them again is the
   * right answer.
   *
   * In a browser the ref is not enough: F5 remounts everything, and "startup" means
   * sitting down to work, not pressing reload. A session-scoped flag there, so a new tab
   * or a relaunch honours it and a refresh does not (ADR 0027).
   */
  const startupOpened = useRef(false);
  useEffect(() => {
    if (startupOpened.current) return;
    if (!layoutsLoaded) return;
    if (startupAlreadyRan()) {
      startupOpened.current = true;
      return;
    }
    const atStartup = layoutsFromFile.filter((l) => l.startup);
    startupOpened.current = true;
    if (atStartup.length === 0) return;
    markStartupRan();
    void (async () => {
      for (const layout of atStartup) await handleApplyLayout(layout);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layoutsLoaded, layoutsFromFile]);

  // A ref, so two presses in a row take two entries rather than the same one twice; the
  // count is state because it decides whether the command is offered at all.
  const closedStack = useRef<ClosedEntry[]>([]);
  const [closedCount, setClosedCount] = useState(0);
  const remember = (entry: ClosedEntry) => {
    closedStack.current = [...closedStack.current, entry].slice(-CLOSED_CAP);
    setClosedCount(closedStack.current.length);
  };

  /**
   * A machine named the way the library names it today, found by id.
   *
   * A pane's `connectionName` is a label: a preset or a layout may have named it "Logs".
   * Reopening goes by the id the session was opened with, and only falls back to the label
   * when that machine has left the library — where the opener says so in the pane.
   */
  const machineOf = (session: TerminalSession) =>
    session.connectionId === 'local'
      ? undefined
      : ((conns.connections ?? []).find((c) => c.id === session.connectionId)?.name ??
        session.connectionName);

  /**
   * A new pane on what a closed one showed: a new session, not the old one.
   *
   * A terminal gets a fresh shell on the same machine, through the same opener as a split
   * (its pre-connect hook, its fallbacks); a local one starts where a new shell does, since
   * the directory went with the shell. An agent pane resumes its conversation again, and a
   * files pane opens on the same side, where it was asked to.
   */
  const reopenLeaf = async (leaf: LeafPaneNode): Promise<LeafPaneNode> => {
    if (leaf.type === 'files') return createFilesPane(leaf.side, true, leaf.startPath);
    if (leaf.type === 'agent') {
      const adapter = shippedAdapter(leaf.agent.toolId);
      const machine =
        leaf.session.connectionId === 'local'
          ? null
          : ((conns.connections ?? []).find((c) => c.id === leaf.session.connectionId) ?? null);
      if (adapter && (machine || leaf.session.connectionId === 'local')) {
        const id = await resumeSession(machine, adapter, leaf.agent.conversationId, leaf.agent.cwd);
        return createAgentPane({ ...leaf.session, id, note: undefined }, leaf.agent, true);
      }
      // The tool or the machine is gone: a shell where it ran, saying nothing false.
    }
    const machine = machineOf(leaf.session);
    const session = await sessionForTarget(machine ? { machine, command: '' } : undefined);
    return createTerminalPane(session, true);
  };

  /**
   * Open the last closed pane or tab again.
   *
   * A pane goes back where it was when its tab is still open: beside the pane that took
   * its place, on the same side, at the same share. If that neighbour is gone too, it
   * splits the tab's focused pane; if the tab is gone, it opens a tab of its own under the
   * old name. A tab comes back as a duplicate does: the same arrangement, fresh sessions.
   */
  const handleReopenClosed = async () => {
    const entry = closedStack.current[closedStack.current.length - 1];
    if (!entry) return;
    closedStack.current = closedStack.current.slice(0, -1);
    setClosedCount(closedStack.current.length);
    try {
      if (entry.kind === 'tab') {
        const named = mapLeaves(entry.tree, (leaf) => {
          if (!('session' in leaf)) return leaf;
          const machine = machineOf(leaf.session);
          return machine
            ? { ...leaf, session: { ...leaf.session, connectionName: machine } }
            : leaf;
        });
        if (named) await openPlans([planFromTree(named, entry.name)], entry.name);
        return;
      }
      const leaf = await reopenLeaf(entry.leaf);
      setTabGroups((prev) => {
        const home = prev.find((tab) => tab.id === entry.tabId && tab.paneTree);
        if (!home) {
          const tab: Tab = { id: crypto.randomUUID(), name: entry.tabName, paneTree: leaf };
          setActiveTabId(tab.id);
          return [...prev, tab];
        }
        let tree = entry.slot ? insertAtSlot(home.paneTree, entry.slot, leaf) : home.paneTree;
        if (tree === home.paneTree) {
          const beside = getFocusedPane(tree) ?? getFirstLeafPane(tree);
          if (beside) tree = splitPane(tree, beside.id, 'horizontal', { pane: leaf });
        }
        setActiveTabId(home.id);
        return prev.map((tab) =>
          tab.id === home.id
            ? { ...tab, paneTree: setFocusedPane(tree, leaf.id), zoomedPaneId: undefined }
            : tab,
        );
      });
      setMainView('terminal');
    } catch (error) {
      const msg = typeof error === 'string' ? error : error instanceof Error ? error.message : '';
      setToastType('error');
      setToastMessage(msg || t('ws.errReopen'));
    }
  };
  useShortcut('pane.reopen', () => void handleReopenClosed(), closedCount > 0);

  /**
   * Release what closed panes held: each kind knows what that means for itself (a session
   * ended, a screen dropped, an SFTP handle closed). Every close goes through here, after
   * the panes have left the tree; a pane that only moves (detach, swap, zoom, merge) does not.
   */
  const releasePanes = async (panes: LeafPaneNode[]) => {
    const { failed } = await disposeAllPanes(panes);
    for (const { pane, error } of failed) {
      console.error('[Workspace] Failed to dispose pane:', pane.id, error);
    }
  };

  // Handle close pane
  // async since the multi-terminal confirmation is the app's dialog now, not the browser's
  // blocking box. The caller does not await it: closing a pane has no result to report.
  const handleClosePane = async (paneId: string) => {
    if (!activeTabId) return;

    // Check how many terminals will be closed
    const activeTab = tabGroups.find((t) => t.id === activeTabId);
    if (!activeTab) return;

    // Check how many terminals are in this specific pane subtree
    const sessionsInPane = getSessionsInPane(activeTab.paneTree, paneId);
    const sessionCount = sessionsInPane.length;

    // Ask confirmation ONLY if closing this pane will close multiple terminals
    // (don't ask for single terminal in a tab with multiple terminals - that's annoying)
    if (sessionCount > 1) {
      const ok = await askConfirm({
        title: t('ws.closePaneTitle', { count: sessionCount }),
        body: t('ws.closePaneWhy', { count: sessionCount }),
        action: t('tm.closeAll'),
        danger: true,
      });
      if (!ok) return;
    }

    // Remembered before it goes, with where it was, so it can come back there.
    const closing = findPaneById(activeTab.paneTree, paneId);
    if (closing && isLeaf(closing) && reopenable(closing)) {
      remember({
        kind: 'pane',
        leaf: keptLeaf(closing),
        tabId: activeTab.id,
        tabName: activeTab.name,
        slot: paneSlot(activeTab.paneTree, paneId),
      });
    }

    setTabGroups((prev) => {
      // Remember current tab index BEFORE any modifications
      const currentTabIndex = prev.findIndex((t) => t.id === activeTabId);

      const newTabs = prev
        .map((tab) => {
          if (tab.id !== activeTabId) return tab;

          const newTree = closePane(tab.paneTree, paneId);

          // If tree becomes empty, mark tab for removal
          if (!newTree) {
            return null;
          }

          // Auto-focus another pane if the closed pane was focused
          const focusedPane = getFocusedPane(newTree);
          if (!focusedPane) {
            // No pane is focused, focus the first available one
            const allPanes = getAllPanes(newTree);
            if (allPanes.length > 0) {
              return { ...tab, paneTree: setFocusedPane(newTree, allPanes[0].id) };
            }
          }

          return { ...tab, paneTree: newTree };
        })
        .filter((tab): tab is Tab => tab !== null);

      // If we removed the active tab, switch to the previous or next tab
      const stillExists = newTabs.find((t) => t.id === activeTabId);
      if (!stillExists && newTabs.length > 0) {
        // Try to go to the previous tab, or next tab if we were at index 0
        // Make sure the index is valid after removal
        const newIndex = Math.min(
          currentTabIndex > 0 ? currentTabIndex - 1 : 0,
          newTabs.length - 1,
        );
        if (newTabs[newIndex]) {
          setActiveTabId(newTabs[newIndex].id);
        }
      } else if (newTabs.length === 0) {
        setActiveTabId(null);
      }

      return newTabs;
    });

    if (closing) await releasePanes(getAllPanes(closing));
  };

  // Handle focus pane
  const handleFocusPane = (paneId: string) => {
    if (!activeTabId) return;

    setTabGroups((prev) =>
      prev.map((tab) => {
        if (tab.id === activeTabId) {
          return {
            ...tab,
            paneTree: setFocusedPane(tab.paneTree, paneId),
            // Focus moving to another pane ends a zoom: that pane is hidden, and keys going
            // to a pane nobody can see is the one outcome worse than the layout coming back.
            zoomedPaneId: tab.zoomedPaneId === paneId ? tab.zoomedPaneId : undefined,
          };
        }
        return tab;
      }),
    );
  };

  /**
   * Show one pane alone over its tab, or put the layout back.
   *
   * The tree is not touched: the other panes stay where they are, sessions open, and the
   * same call with the same pane restores exactly what was there. Found by pane rather
   * than by the active tab, so the tab's own badge can restore a tab that is not active.
   */
  const handleToggleZoom = (paneId: string) => {
    setTabGroups((prev) =>
      prev.map((tab) => {
        const node = findPaneById(tab.paneTree, paneId);
        if (!node || !tab.paneTree || tab.paneTree.type !== 'split') return tab;
        if (tab.zoomedPaneId === paneId) return { ...tab, zoomedPaneId: undefined };
        return { ...tab, paneTree: setFocusedPane(tab.paneTree, paneId), zoomedPaneId: paneId };
      }),
    );
  };

  // Handle split ratio change
  const handleSplitRatioChange = (splitId: string, newRatio: number) => {
    if (!activeTabId) return;

    setTabGroups((prev) =>
      prev.map((tab) => {
        if (tab.id === activeTabId) {
          return { ...tab, paneTree: updateSplitRatio(tab.paneTree, splitId, newRatio) };
        }
        return tab;
      }),
    );
  };

  // Handle switch tab (now switches between tab groups)
  const handleSwitchTab = (tabId: string) => {
    setActiveTabId(tabId);
    // A terminal tab IS the terminal view. With the strips merged there is no separate
    // "Terminal" button left to come back with, so picking a tab has to do it — else
    // the tab changes underneath a dashboard that stays on screen.
    setMainView('terminal');
  };

  // Handle reorder tabs
  const handleReorderTabs = (newTabOrder: Tab[]) => {
    setTabGroups(newTabOrder);
  };

  // Handle close tab - gracefully close all terminals in a tab and remove it
  const handleCloseTab = async (tabId: string) => {
    const tabToClose = tabGroups.find((t) => t.id === tabId);
    if (!tabToClose) return;

    // A tab of one pane comes back as that pane, so an agent pane is resumed rather than
    // rebuilt as a shell; a tab of several comes back as its arrangement.
    const tree = tabToClose.paneTree;
    if (tree && isLeaf(tree)) {
      if (reopenable(tree)) {
        remember({
          kind: 'pane',
          leaf: keptLeaf(tree),
          tabId,
          tabName: tabToClose.name,
          slot: null,
        });
      }
    } else if (tree) {
      // Its Quick SSH panes stay closed, as a pane alone does.
      const kept = keptTree(tree);
      if (kept) remember({ kind: 'tab', name: tabToClose.name, tree: kept });
    }

    // Remove the tab
    setTabGroups((prev) => {
      const newTabs = prev.filter((t) => t.id !== tabId);

      // If we're closing the active tab, switch to another tab
      if (activeTabId === tabId && newTabs.length > 0) {
        const closedTabIndex = prev.findIndex((t) => t.id === tabId);
        // Switch to the tab before, or the first tab if we closed the first one
        const newActiveIndex = Math.max(0, closedTabIndex - 1);
        setActiveTabId(newTabs[newActiveIndex].id);
      } else if (newTabs.length === 0) {
        setActiveTabId(null);
      }

      return newTabs;
    });

    await releasePanes(getAllPanes(tabToClose.paneTree));
  };

  // Handle detach pane - extract a pane from current tab and create a new tab with it
  const handleDetachPane = (paneId: string) => {
    if (!activeTabId) return;

    const activeTab = tabGroups.find((t) => t.id === activeTabId);
    if (!activeTab) return;

    // Extract the pane from the current tab's tree
    const { extractedPane, remainingTree } = extractPane(activeTab.paneTree, paneId);

    if (!extractedPane) {
      console.error('[Workspace] Failed to extract pane:', paneId);
      return;
    }

    // Create a new tab with the extracted pane
    const newTab: Tab = {
      id: crypto.randomUUID(),
      name: paneKind(extractedPane).title(extractedPane),
      paneTree: { ...extractedPane, isFocused: true },
    };

    // Update tab groups
    setTabGroups((prev) => {
      // If remaining tree is empty, remove the old tab
      if (!remainingTree) {
        return [...prev.filter((t) => t.id !== activeTabId), newTab];
      }

      // Otherwise, update the old tab and add the new one
      return [
        ...prev.map((t) => (t.id === activeTabId ? { ...t, paneTree: remainingTree } : t)),
        newTab,
      ];
    });

    // Switch to the newly created tab
    setActiveTabId(newTab.id);
  };

  // Handle rename tab
  const handleRenameTab = (tabId: string, newName: string) => {
    setTabGroups((prev) => prev.map((tab) => (tab.id === tabId ? { ...tab, name: newName } : tab)));
  };

  // Handle merge tab - drag a tab and drop it into another tab's pane area
  const handleMergeTab = (sourceTabId: string, targetTabId: string) => {
    if (sourceTabId === targetTabId) return;

    const sourceTab = tabGroups.find((t) => t.id === sourceTabId);
    const targetTab = tabGroups.find((t) => t.id === targetTabId);

    if (!sourceTab || !targetTab || !sourceTab.paneTree || !targetTab.paneTree) return;

    // Get all panes from source tab
    const sourcePanes = getAllPanes(sourceTab.paneTree);
    if (sourcePanes.length === 0) return;

    // Merge by splitting the target tab with the first pane from source
    // For simplicity, we'll add the entire source tree as a vertical split
    const mergedTree = {
      id: crypto.randomUUID(),
      type: 'split' as const,
      direction: 'vertical' as const,
      ratio: 0.5,
      children: [targetTab.paneTree, sourceTab.paneTree] as [AnyPaneNode, AnyPaneNode],
    };

    // Update tabs: remove source, update target
    setTabGroups((prev) =>
      prev
        .filter((t) => t.id !== sourceTabId)
        // A zoom on the target would hide the panes that just arrived.
        .map((t) =>
          t.id === targetTabId ? { ...t, paneTree: mergedTree, zoomedPaneId: undefined } : t,
        ),
    );

    // Keep active tab on the merged one
    setActiveTabId(targetTabId);
  };

  // Handle reorganize pane - drag a pane within the same tab to reorganize layout
  const handleReorganizePane = (
    sourcePaneId: string,
    targetPaneId: string,
    position: 'top' | 'bottom' | 'left' | 'right',
  ) => {
    if (!activeTabId) return;

    const activeTab = tabGroups.find((t) => t.id === activeTabId);
    if (!activeTab || !activeTab.paneTree) return;

    // Use the reorganizePane utility to restructure the tree
    const reorganizedTree = reorganizePane(
      activeTab.paneTree,
      sourcePaneId,
      targetPaneId,
      position,
    );

    // Update the active tab with the new tree
    setTabGroups((prev) =>
      prev.map((tab) => (tab.id === activeTabId ? { ...tab, paneTree: reorganizedTree } : tab)),
    );
  };

  /**
   * Exchange two panes of one tab. Nothing is reopened: the nodes move with their
   * sessions, and the terminal pool hands each its screen back where it lands. A zoom
   * ends, because a swap nobody can see is a swap nobody asked for.
   */
  const handleSwapPanes = (sourcePaneId: string, targetPaneId: string) => {
    setTabGroups((prev) =>
      prev.map((tab) => {
        const paneTree = swapPanes(tab.paneTree, sourcePaneId, targetPaneId);
        return paneTree === tab.paneTree ? tab : { ...tab, paneTree, zoomedPaneId: undefined };
      }),
    );
  };

  // Handle save Quick SSH connection
  const handleSaveQuickSSH = (sessionId: string) => {
    // Get connection info for this session
    const connectionInfo = quickSSHConnections.get(sessionId);
    if (!connectionInfo) {
      console.error('[Workspace] No connection info found for session:', sessionId);
      return;
    }

    // Check if app is locked
    if (isLocked) {
      // Store the action to execute after unlock
      setPendingActionAfterUnlock(() => () => {
        setConnectionFormPrefill(connectionInfo);
        setEditingConnection(null);
        setShowForm(true);
      });

      setShowUnlockModal(true);
      return;
    }

    // Store prefill data and open form for creating new connection
    setConnectionFormPrefill(connectionInfo);
    setEditingConnection(null); // null = creating new connection
    setShowForm(true);
  };

  // Open a collection in the main area (from the sidebar). Clear any selected machine so the
  // sidebar highlight follows what's actually focused instead of leaving a stale machine lit.
  const handleOpenCollection = (collectionId: string) => {
    selectConnection(null);
    setOpenCollectionId(collectionId);
    setMainView('collection');
  };
  const handleCloseCollection = () => {
    setOpenCollectionId(null);
    setMainView('terminal');
  };

  // Open a machine's dashboard in the main area (single-click). Selecting it too keeps the
  // sidebar highlight in sync; double-click on a row connects instead (handleConnect).
  const handleOpenMachine = (connection: ConnectionInfo) => {
    selectConnection(connection.id);
    setOpenMachineId(connection.id);
    setMainView('machine');
  };
  const handleCloseMachine = () => {
    setOpenMachineId(null);
    setMainView(openCollectionId ? 'collection' : 'terminal');
  };

  // Sidebar collection actions (accounts context).
  // Two different questions that used to share one answer (ADR 0018). A local
  // vault now has collections as well, so structure is gated on having them, and
  // only genuinely collaborative surfaces are gated on being a server.
  const hasCollections = conns.writableCollections !== undefined;
  const isServerContext = conns.isServerContext === true;
  const handleNewMachineInCollection = (collectionId: string, folder: string | null = null) => {
    setFormDefaultCollectionId(collectionId);
    setFormDefaultFolder(folder);
    setEditingConnection(null);
    setConnectionFormPrefill(null);
    setShowForm(true);
  };
  const handleDeleteCollectionConfirmed = async () => {
    if (!deleteCollectionTarget) return;
    const { id } = deleteCollectionTarget;
    try {
      // A vault deletes through the core; a server through the zero-knowledge API.
      if (conns.deleteCollection) await conns.deleteCollection(id);
      else await Backend.Collections.remove(id);
      if (openCollectionId === id) handleCloseCollection();
      await conns.refresh();
    } catch (err) {
      console.error('Failed to delete collection:', err);
    } finally {
      setDeleteCollectionTarget(null);
    }
  };

  // Derive the open collection's machines + header from the decrypted connections.
  const openCollectionMachines = openCollectionId
    ? conns.connections.filter((c) => c.collectionId === openCollectionId)
    : [];
  const openCollectionMeta = openCollectionMachines[0];
  const openCol = conns.collections?.find((c) => c.id === openCollectionId);
  const openMachine = openMachineId
    ? conns.connections.find((c) => c.id === openMachineId)
    : undefined;
  const openCollectionName =
    openCol?.name ?? openCollectionMeta?.collectionName ?? t('coll.fallbackName');
  const openCollectionColor = openCol?.color ?? openCollectionMeta?.collectionColor ?? null;
  const openCollectionRole = openCol?.role ?? openCollectionMeta?.collectionRole ?? null;
  const openCollectionWritable = openCollectionRole === 'owner' || openCollectionRole === 'editor';

  // Folder paths available as move destinations for a machine, sorted. In a
  // collection: its declared folders + those inferred from its machines. In local
  // context (no collection): every folder used across the personal machines.
  const folderPathsForMachine = (m: ConnectionInfo): string[] => {
    const s = new Set<string>();
    const add = (p: string) => {
      const segs = p.split('/');
      for (let i = 1; i <= segs.length; i++) s.add(segs.slice(0, i).join('/'));
    };
    if (m.collectionId) {
      const declared = conns.collections?.find((c) => c.id === m.collectionId)?.folders ?? [];
      for (const f of declared) if (f.name) add(f.name);
      for (const c of conns.connections)
        if (c.collectionId === m.collectionId && c.folder) add(c.folder);
    } else {
      for (const c of conns.connections) if (!c.collectionId && c.folder) add(c.folder);
    }
    return [...s].sort((a, b) => a.localeCompare(b));
  };

  // The collection and machine tabs live in the terminal strip, after the terminal
  // tabs and before the "+", which is where the mock keeps them (`#mtabs`). They had
  // their own strip above it, so opening a machine produced two bars — and the
  // terminal one, `relative z-10` like the dashboard overlay and later in the DOM,
  // painted over the dashboard it has nothing to say about.
  const viewTabs =
    openCollectionId || openMachine || agentsOpen ? (
      <>
        {openCollectionId && (
          <div
            className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium ${
              mainView === 'collection'
                ? 'bg-background text-foreground'
                : 'text-muted-foreground hover:bg-muted'
            }`}
          >
            <button onClick={() => setMainView('collection')} className="flex items-center gap-1.5">
              <svg
                className="h-4 w-4"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 3l9 5-9 5-9-5 9-5z" />
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M3.5 12L12 17l8.5-5M3.5 16L12 21l8.5-5"
                />
              </svg>
              <span className="max-w-[160px] truncate">{openCollectionName}</span>
            </button>
            <button
              onClick={handleCloseCollection}
              className="rounded p-0.5 text-muted-foreground hover:bg-muted"
              aria-label={t('ws.closeCollection')}
            >
              <svg
                className="h-3.5 w-3.5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        )}
        {agentsOpen && (
          <div
            className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium ${
              mainView === 'agents'
                ? 'bg-background text-foreground'
                : 'text-muted-foreground hover:bg-muted'
            }`}
          >
            <button
              onClick={() => setMainView('agents')}
              className="flex items-center gap-1.5"
              data-testid="nav-agents"
            >
              <svg
                className="h-4 w-4"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
              >
                <rect x="4" y="7" width="16" height="12" rx="2" />
                <path strokeLinecap="round" d="M12 7V4M9 13h.01M15 13h.01" />
              </svg>
              <span>{t('agent.title')}</span>
            </button>
            <button
              onClick={() => {
                setAgentsOpen(false);
                if (mainView === 'agents') setMainView('terminal');
              }}
              className="rounded p-0.5 text-muted-foreground hover:bg-muted"
              aria-label={t('agent.close')}
              data-testid="nav-agents-close"
            >
              <svg
                className="h-3.5 w-3.5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        )}
        {openMachine && (
          <div
            className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium ${
              mainView === 'machine'
                ? 'bg-background text-foreground'
                : 'text-muted-foreground hover:bg-muted'
            }`}
          >
            <button onClick={() => setMainView('machine')} className="flex items-center gap-1.5">
              <svg
                className="h-4 w-4"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
              >
                <rect x="3" y="5" width="18" height="6" rx="1.5" />
                <rect x="3" y="13" width="18" height="6" rx="1.5" />
                <path strokeLinecap="round" d="M6.5 8h.01M6.5 16h.01" />
              </svg>
              <span className="max-w-[160px] truncate">{openMachine.name}</span>
            </button>
            <button
              onClick={handleCloseMachine}
              className="rounded p-0.5 text-muted-foreground hover:bg-muted"
              aria-label={t('dash.close')}
            >
              <svg
                className="h-3.5 w-3.5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        )}
      </>
    ) : null;

  return (
    <div className="flex h-screen flex-col bg-background text-foreground">
      {/* Header (design mock: brand · context pill · actions) */}
      {/* Accounts context: m-appbar-fit forces one row + non-shrinking children, so OverflowNav's
          scrollWidth measurement is meaningful and the pastille stays pinned right. */}
      <header
        ref={appbarRef}
        data-testid="app-bar"
        className={`m-appbar${navActions?.length ? ' m-appbar-fit' : ''}${
          focusActive
            ? ` fixed left-0 right-0 top-0 z-[55] shadow-lg transition-transform duration-200 ${
                focusReveal ? 'translate-y-0' : '-translate-y-full'
              }`
            : ''
        }`}
      >
        <div className="m-brand">
          <img src={riteLandscape} alt="Rite" className="h-[26px] rounded-[7px]" />
        </div>
        {instanceName && (
          <span className="m-chip" title={t('ws.serverInstance')}>
            <span className="m-dot" />
            {instanceName}
          </span>
        )}
        <ContextPill />
        <span className="m-spacer" />

        {/* New Terminal — server shell in a server context, the local pick otherwise;
            absent where the instance does not allow a shell on itself. */}
        {terminalOffered && (
          <button
            onClick={() => {
              leavePage();
              handleNewLocalTerminal();
            }}
            className="m-btn m-btn-primary m-btn-sm"
            title={
              theirShell
                ? `New server terminal (${serverShell})`
                : `New Local Terminal (${settings.defaultShell.split('/').pop()})`
            }
          >
            <IconTerminal className="h-4 w-4" />
            <span className="hidden md:inline">{t('ws.terminal')}</span>
          </button>
        )}

        {/* Local-shell selector — hidden in a server context (the server sets the
            shell), and hidden when this person took it out of their toolbar. */}
        {shellButtons.picker && toolbarPrefs.shellPicker && (
          <button
            ref={defaultShellButtonRef}
            onClick={async () => {
              if (!showDefaultShellDropdown) await checkInstalledShells();
              setShowDefaultShellDropdown(!showDefaultShellDropdown);
            }}
            className="m-btn m-btn-sm"
            title={t('ws.selectShell')}
          >
            <span>{shells.find((s) => s.path === settings.defaultShell)?.icon || '🐚'}</span>
            <span className="hidden text-muted-foreground md:inline">
              {settings.defaultShell.split('/').pop()}
            </span>
            <IconChevronDown className="h-3 w-3 text-muted-foreground" />
          </button>
        )}

        {/* Focus mode (client/native only): hide the toolbar, terminals fill the screen.
            F11 keeps working with the button hidden — that is the point of hiding. */}
        {native && toolbarPrefs.focusMode && (
          <button
            onClick={() => {
              leavePage();
              toggleFocus();
            }}
            className={`m-btn m-btn-sm${focusActive ? ' text-primary' : ''}`}
            title={t('ws.focusMode')}
            aria-pressed={focusActive}
          >
            <svg
              className="h-4 w-4"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"
              />
            </svg>
          </button>
        )}

        {/* The files view: two panes, each picking this computer or a machine (ADR 0034). */}
        <button
          onClick={() => {
            leavePage();
            handleOpenFiles();
          }}
          className="m-btn m-btn-sm"
          title={t('files.openTitle')}
          data-testid="toolbar-files"
        >
          <IconFolder className="h-4 w-4" />
          <span className="hidden md:inline">{t('files.open')}</span>
        </button>

        {/* Quick SSH — hidden when the server forbids it (server-governed capability),
            and when this person hid it. The two are not the same thing: the first is
            a rule, the second is a view, and only the rule decides what is allowed. */}
        {allowQuickSsh && toolbarPrefs.quickSsh && (
          <button
            onClick={() => {
              leavePage();
              setShowQuickSSH(true);
            }}
            className="m-btn m-btn-sm"
            title={t('ws.quickSshConnect')}
          >
            <IconBolt className="h-4 w-4" />
            <span className="hidden md:inline">{t('ws.quickSsh')}</span>
          </button>
        )}

        {/* The agent manager (ADR 0022 §4). A view, so the button OPENS it and the tab
            strip then carries a closable chip for it — the mock's arrangement, and the
            reason the chip is not permanent. */}
        {toolbarPrefs.agents && (
          <button
            onClick={() => {
              leavePage();
              setAgentsOpen(true);
              setMainView('agents');
            }}
            className="m-btn m-btn-sm"
            title={t('agent.open')}
            data-testid="toolbar-agents"
          >
            <svg
              className="h-4 w-4"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <rect x="4" y="7" width="16" height="12" rx="2" />
              <path strokeLinecap="round" d="M12 7V4M9 13h.01M15 13h.01" />
            </svg>
            <span className="hidden md:inline">{t('agent.title')}</span>
          </button>
        )}

        {/* Collapsible nav (Teams / Collections / Admin) — folds into "⋯" before the row wraps. */}
        {navActions?.length ? <OverflowNav actions={navActions} appbarRef={appbarRef} /> : null}

        {/* Shell-provided always-visible actions (e.g. the notifications bell). */}
        {headerExtra}

        {identity ? (
          // Accounts context: the pastille owns Settings + Sign out.
          <ProfilePastille
            username={identity.username}
            role={identity.role}
            instanceName={instanceName}
            onSettings={() => setShowSettings(true)}
            onSignOut={() => lock()}
          />
        ) : (
          <>
            {/* First run, or a locked vault: the call to action stays a primary BUTTON and
                does not move into the menu. It is the one thing a new window is for, and
                hiding "Create vault" behind a chevron costs a first-time reader the only
                affordance that matters. The menu repeats it, for whoever opens the menu. */}
            {isLocked && (
              <button
                onClick={() => (isFirstRun ? openCreateVault() : setShowUnlockModal(true))}
                className="m-btn m-btn-primary m-btn-sm"
                title={isFirstRun ? t('ws.createVaultTitle') : t('ws.unlockVaultTitle')}
                data-testid="vault-primary-action"
              >
                <IconLock className="h-4 w-4" />
                <span className="hidden md:inline">
                  {isFirstRun ? t('ws.createVault') : t('ws.unlockVault')}
                </span>
              </button>
            )}
            {/* Settings is reachable while locked, on purpose (base-first, ADR 0014): the
                theme, the keyboard, the splits and the language are per-device and have
                nothing to do with a vault. They used to vanish with it. */}
            <VaultPastille
              isLocked={isLocked}
              isFirstRun={!!isFirstRun}
              vaultLabel={nativeContext()?.label ?? undefined}
              onLock={() => lock()}
              onUnlock={() => (isFirstRun ? openCreateVault() : setShowUnlockModal(true))}
              onSettings={() => setShowSettings(true)}
            />
          </>
        )}
      </header>

      {/* Focus-mode hint: shown only in focus mode so the exit affordances stay visible — the user
          is never trapped. Fades to faint but doesn't disappear. */}
      {focusActive && (
        <div className="pointer-events-none fixed bottom-4 left-1/2 z-[56] flex -translate-x-1/2 items-center gap-2 rounded-full border border-border bg-card px-3.5 py-1.5 text-xs text-muted-foreground opacity-90 shadow-lg">
          {t('ws.focusMode')}{' '}
          <kbd className="rounded border border-border border-b-2 bg-background px-1.5 font-mono text-[11px] text-foreground">
            Esc
          </kbd>{' '}
          {t('ws.focusOr')}{' '}
          <kbd className="rounded border border-border border-b-2 bg-background px-1.5 font-mono text-[11px] text-foreground">
            F11
          </kbd>{' '}
          {t('ws.focusExit')}
        </div>
      )}

      {/* Main Content */}
      <main className="flex flex-1 overflow-hidden relative">
        {/* Sidebar: saved connections when a vault is open; otherwise a prompt to
            open one (the local terminal + Quick SSH in the header work without it). */}
        <aside
          className={`m-side relative border-r border-border flex flex-col overflow-hidden ${
            resizingSidebar ? '' : 'transition-all duration-300'
          }`}
          style={{ width: isSidebarOpen ? sidebarWidth : 0 }}
          onTransitionEnd={(e) => {
            if (e.target === e.currentTarget && e.propertyName === 'width') setSidebarSettled(true);
          }}
          data-testid="sidebar"
        >
          {isLocked ? (
            <div className="flex flex-1 flex-col overflow-hidden">
              {/* Collapse toggle — available locked too, so you can reclaim the space without
                  authenticating (the reveal button reopens it, same as when a vault is open). */}
              <div className="flex justify-end p-2">
                <button
                  onClick={() => setIsSidebarOpen(false)}
                  className="m-btn m-btn-ghost p-1"
                  title={t('ws.hideSidebar')}
                  aria-label={t('ws.hideSidebar')}
                >
                  <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M11 19l-7-7 7-7m8 14l-7-7 7-7"
                    />
                  </svg>
                </button>
              </div>
              <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
                <p className="text-sm text-muted-foreground">
                  {isFirstRun && lockedVaults.length === 0
                    ? t('ws.noVaultYet')
                    : t('ws.openVaultHint')}
                </p>
                <button
                  onClick={() => {
                    if (lockedVaults.length > 0) setShowVaultPicker(true);
                    else if (isFirstRun) openCreateVault();
                    else setShowUnlockModal(true);
                  }}
                  className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
                >
                  {isFirstRun && lockedVaults.length === 0
                    ? t('ws.createLocalVault')
                    : t('ws.openLocalVault')}
                </button>
              </div>
            </div>
          ) : (
            <>
              {/* Search (design mock: at the top of the sidebar) */}
              <div className="m-search">
                <svg
                  className="h-4 w-4 flex-none"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2}
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M21 21l-4.35-4.35M11 18a7 7 0 100-14 7 7 0 000 14z"
                  />
                </svg>
                <input
                  value={sidebarQuery}
                  onChange={(e) => setSidebarQuery(e.target.value)}
                  placeholder={t('ws.searchConnections')}
                />
              </div>

              {/* Library header row: eyebrow · + menu · collapse */}
              <div className="m-side-hdr">
                <span className="m-eyebrow">{t('ws.library')}</span>
                <div className="relative ml-auto flex items-center gap-1">
                  <button
                    onClick={() => setShowNewMenu((v) => !v)}
                    aria-label={t('ws.addToLibrary')}
                    title={t('ws.addToLibrary')}
                    className="m-btn m-btn-ghost p-1"
                  >
                    <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M12 5v14M5 12h14"
                      />
                    </svg>
                  </button>
                  {showNewMenu && (
                    <>
                      <div className="fixed inset-0 z-10" onClick={() => setShowNewMenu(false)} />
                      <div className="m-menu absolute right-0 top-full z-20 mt-1">
                        {/* No loose machines (ADR 0016): machines & import are
                        collection-scoped, so the library + creates folders and
                        collections in both contexts. Since ADR 0018 a local vault
                        has collections too, so there is no longer a second branch
                        offering a machine with nowhere to put it. */}
                        <>
                          <button
                            onClick={() => {
                              setShowNewMenu(false);
                              setLibraryFolderEdit({});
                            }}
                          >
                            <svg
                              className="h-4 w-4 flex-none"
                              fill="none"
                              viewBox="0 0 24 24"
                              stroke="currentColor"
                              strokeWidth={2}
                            >
                              <path
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z"
                              />
                            </svg>
                            {t('ws.newFolder')}
                          </button>
                          <button
                            onClick={() => {
                              setShowNewMenu(false);
                              setShowNewCollection(true);
                            }}
                          >
                            <svg
                              className="h-4 w-4 flex-none"
                              fill="none"
                              viewBox="0 0 24 24"
                              stroke="currentColor"
                              strokeWidth={2}
                            >
                              <path
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                d="M12 3l9 5-9 5-9-5 9-5z"
                              />
                              <path
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                d="M3.5 12L12 17l8.5-5M3.5 16L12 21l8.5-5"
                              />
                            </svg>
                            {t('ws.newCollection')}
                          </button>
                        </>
                      </div>
                    </>
                  )}
                  <button
                    onClick={() => setIsSidebarOpen(false)}
                    className="m-btn m-btn-ghost p-1"
                    title={t('ws.hideSidebar')}
                  >
                    <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M11 19l-7-7 7-7m8 14l-7-7 7-7"
                      />
                    </svg>
                  </button>
                </div>
              </div>

              {/* Library tree */}
              <div className="flex-1 overflow-y-auto">
                <LibrarySidebar
                  query={sidebarQuery}
                  connections={connections}
                  selectedId={selectedConnectionId}
                  onSelect={selectConnection}
                  onOpenMachine={handleOpenMachine}
                  onEdit={handleEditConnection}
                  onDelete={handleDeleteConnection}
                  onConnect={handleConnect}
                  onFiles={handleOpenFiles}
                  onForward={setForwardTarget}
                  onMoveMachine={setMoveMachineTarget}
                  onOpenCollection={handleOpenCollection}
                  openCollectionId={mainView === 'collection' ? openCollectionId : null}
                  collections={conns.collections}
                  onNewMachineInCollection={
                    hasCollections ? handleNewMachineInCollection : undefined
                  }
                  onNewFolderInCollection={
                    hasCollections ? (id) => setFolderDialog({ collectionId: id }) : undefined
                  }
                  onNewSubfolder={
                    hasCollections
                      ? (id, parentPath) => setFolderDialog({ collectionId: id, parentPath })
                      : undefined
                  }
                  onNewMachineInFolder={
                    hasCollections
                      ? (id, folderPath) => handleNewMachineInCollection(id, folderPath)
                      : undefined
                  }
                  onRenameFolder={
                    hasCollections
                      ? (id, path, color) =>
                          setFolderDialog({
                            collectionId: id,
                            renamePath: path,
                            initialName: path.split('/').pop() ?? path,
                            initialColor: color,
                          })
                      : undefined
                  }
                  onDeleteFolder={
                    hasCollections
                      ? (id, path) => setDeleteSubfolder({ collectionId: id, path })
                      : undefined
                  }
                  onImportToCollection={
                    hasCollections
                      ? (id) => {
                          setImportCollectionId(id);
                          setShowImportSSH(true);
                        }
                      : undefined
                  }
                  onOpenMembers={isServerContext ? (id) => setMembersCollectionId(id) : undefined}
                  onOpenBoard={
                    hasCollections && conns.readBoard ? (id) => setBoardCollectionId(id) : undefined
                  }
                  onRenameCollection={
                    hasCollections
                      ? (id, name, color) =>
                          setCollectionEdit({
                            id,
                            name,
                            color,
                            hc: conns.collections?.find((c) => c.id === id)?.hc,
                          })
                      : undefined
                  }
                  onDeleteCollection={
                    hasCollections
                      ? (id, name) => setDeleteCollectionTarget({ id, name })
                      : undefined
                  }
                  libraryFolders={hasCollections ? tree.folders : undefined}
                  collectionPlacement={hasCollections ? tree.placement : undefined}
                  onNewLibrarySubfolder={
                    hasCollections ? (parent) => setLibraryFolderEdit({ parent }) : undefined
                  }
                  onNewCollectionInFolder={
                    hasCollections
                      ? (folderId) => {
                          setPendingCollectionFolder(folderId);
                          setShowNewCollection(true);
                        }
                      : undefined
                  }
                  onRenameLibraryFolder={
                    hasCollections
                      ? (id, name, color) => setLibraryFolderEdit({ id, name, color })
                      : undefined
                  }
                  onDeleteLibraryFolder={
                    hasCollections ? (id, name) => setDeleteFolderTarget({ id, name }) : undefined
                  }
                  onMoveCollection={
                    hasCollections ? (id, name) => setMoveCollectionTarget({ id, name }) : undefined
                  }
                />
              </div>
            </>
          )}
          {isSidebarOpen && sidebarSettled && (
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label={t('ws.resizeSidebar')}
              title={t('ws.resizeSidebar')}
              onPointerDown={startSidebarResize}
              onDoubleClick={resetSidebarWidth}
              className="absolute right-0 top-0 z-20 h-full w-1.5 cursor-col-resize hover:bg-primary/30"
              data-testid="sidebar-resize"
            />
          )}
        </aside>

        {/* The reveal arrow for a closed sidebar: shown while the pointer is near the left
            edge, and while it has keyboard focus. `pointer-events-none` when hidden is the
            half that matters — an invisible button still catches clicks, and this one sits
            over the terminal. */}
        {!isSidebarOpen && (
          <button
            onClick={() => setIsSidebarOpen(true)}
            title={t('ws.showSidebar')}
            aria-label={t('ws.showSidebar')}
            data-testid="sidebar-reveal"
            className={`absolute left-0 top-1/2 z-30 -translate-y-1/2 rounded-r-md border border-l-0 border-border bg-card p-2 shadow-lg transition-opacity hover:bg-muted focus:pointer-events-auto focus:opacity-100 ${
              nearLeftEdge ? 'opacity-100' : 'pointer-events-none opacity-0'
            }`}
          >
            <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M13 5l7 7-7 7M5 5l7 7-7 7"
              />
            </svg>
          </button>
        )}

        {/* Main content: the terminal manager, kept mounted so sessions survive. A
            collection, a machine or the agent manager shows as a view inside it. */}
        <div className="relative flex min-w-0 flex-1 flex-col">
          <div className="relative flex min-h-0 flex-1 flex-col">
            {/* Main panel - Terminal Manager */}
            <ErrorBoundary level="feature" name="TerminalManager">
              <TerminalManager
                viewTabs={viewTabs}
                /* Every view goes through the pane area rather than over the whole
                   component, so the tab strip stays: the collection and machine views
                   were `inset-0 z-20` overlays that covered it, and with it the way back
                   to the terminals and to each other. Under the strip, a view's header is
                   not painted over either — what the `z-20` had been raised to fix. */
                viewOverlay={
                  openMachine && mainView === 'machine' ? (
                    <MachineDashboard
                      key={openMachine.id}
                      connection={openMachine}
                      connections={conns.connections}
                      onConnect={handleConnect}
                      onFiles={handleOpenFiles}
                      onEdit={handleEditConnection}
                      onForward={setForwardTarget}
                      startForward={conns.startForward}
                      onPersistForwards={async (c, forwards) => {
                        await conns.update({ id: c.id, forwards });
                        await conns.refresh();
                      }}
                      execRemote={conns.execRemote}
                      onRunInPane={handleRunInPane}
                    />
                  ) : openCollectionId && mainView === 'collection' ? (
                    <CollectionView
                      key={openCollectionId}
                      name={openCollectionName}
                      color={openCollectionColor}
                      role={isServerContext ? openCollectionRole : null}
                      hc={openCol?.hc}
                      machines={openCollectionMachines}
                      folders={openCol?.folders}
                      declared={declaredWords}
                      // Only for a collection this reader may write: a viewer sees the words on
                      // the machines and has nothing to declare.
                      onOpenLabels={
                        conns.renameCollection && openCollectionWritable
                          ? () => setLabelsCollection(openCollectionId)
                          : undefined
                      }
                      canWrite={openCollectionWritable}
                      onConnect={handleConnect}
                      onEdit={handleEditConnection}
                      onMove={openCollectionWritable ? setMoveMachineTarget : undefined}
                      onNewMachine={(folderPath) => {
                        setFormDefaultCollectionId(openCollectionId);
                        setFormDefaultFolder(folderPath ?? null);
                        setEditingConnection(null);
                        setConnectionFormPrefill(null);
                        setShowForm(true);
                      }}
                      onNewFolder={(parentPath) =>
                        openCollectionId &&
                        setFolderDialog({ collectionId: openCollectionId, parentPath })
                      }
                      onImport={() => {
                        setImportCollectionId(openCollectionId);
                        setShowImportSSH(true);
                      }}
                      isPersonal={openCol?.isPersonal}
                      // A vault has one member by definition, so there is nothing to
                      // manage and no role worth showing (ADR 0018).
                      onOpenMembers={
                        isServerContext && !openCol?.isPersonal
                          ? () => setMembersCollectionId(openCollectionId)
                          : undefined
                      }
                      onOpenBoard={
                        hasCollections && conns.readBoard
                          ? () => setBoardCollectionId(openCollectionId)
                          : undefined
                      }
                    />
                  ) : agentsOpen && mainView === 'agents' ? (
                    <ErrorBoundary level="feature" name="AgentManager">
                      <AgentManager
                        connections={conns.connections}
                        machineId={agentMachineId}
                        onPickMachine={setAgentMachineId}
                        probeAgents={conns.probeAgents}
                        manageAgents={conns.manageAgents}
                        declared={declaredWords}
                        vocabulary={labelOffers}
                        declareFor={declareFor}
                        onResume={handleResumeAgent}
                        onOpenFile={handleOpenAgentFile}
                        onNew={(machine, adapter, cwd) =>
                          void handleNewAgent(machine, adapter, cwd)
                        }
                        mode={serverKeys.mode}
                      />
                    </ErrorBoundary>
                  ) : undefined
                }
                tabGroups={tabGroups}
                activeTabId={activeTabId}
                onSplitPane={handleSplitPane}
                onClosePane={handleClosePane}
                onFocusPane={handleFocusPane}
                onSplitRatioChange={handleSplitRatioChange}
                onSwitchTab={handleSwitchTab}
                onApplyLayout={
                  toolbarPrefs.layouts && layoutsAvailable ? handleApplyLayout : undefined
                }
                layoutConnections={conns.connections ?? []}
                layoutLibraryReadable={!isLocked}
                onReorderTabs={handleReorderTabs}
                onDetachPane={handleDetachPane}
                onRenameTab={handleRenameTab}
                onMergeTab={handleMergeTab}
                onCloseTab={handleCloseTab}
                onDuplicateTab={(id) => void handleDuplicateTab(id)}
                onCloseOtherTabs={(id) => void handleCloseOtherTabs(id)}
                onToggleBroadcast={(id) => toggleBroadcast(id, activeSessions(id))}
                onReorganizePane={handleReorganizePane}
                onToggleZoom={handleToggleZoom}
                onSwapPanes={handleSwapPanes}
                onNewLocalTerminal={terminalOffered ? handleNewLocalTerminal : undefined}
                shellMenu={toolbarPrefs.newTerminalMenu ? newTerminalShells : undefined}
                probeShells={!theirShell}
                onSaveQuickSSH={handleSaveQuickSSH}
                quickSSHSessions={Array.from(quickSSHConnections.keys())}
              />
            </ErrorBoundary>
          </div>
        </div>
        {/* The route's page, over the work area and under the bar. The workspace stays
            mounted beneath it, so live terminals survive a trip to Collections. */}
        {page && (
          <div
            className="absolute inset-0 z-40 flex flex-col bg-background text-foreground"
            data-testid="app-page"
          >
            {page}
          </div>
        )}
      </main>

      {/* Connection Form Modal */}
      {showForm && (
        <ConnectionForm
          labelOffers={labelOffers}
          connection={editingConnection}
          prefillData={connectionFormPrefill}
          create={conns.create}
          update={conns.update}
          reveal={conns.reveal}
          jumpCandidates={conns.connections}
          collectionTargets={conns.writableCollections}
          // The collection's own vocabulary, over the form rather than instead of it.
          onDeclareLabels={conns.renameCollection ? (id) => setLabelsCollection(id) : undefined}
          // The vocabulary dialog is layered over this form; Escape is its key, not
          // the form's, or dismissing the dialog would discard everything typed here.
          escapeDisabled={labelsCollection !== null}
          defaultCollectionId={formDefaultCollectionId}
          defaultFolder={formDefaultFolder}
          onClose={() => {
            setShowForm(false);
            setEditingConnection(null);
            setConnectionFormPrefill(null);
            setFormDefaultCollectionId(null);
            setFormDefaultFolder(null);
          }}
          onSuccess={() => {
            fetchConnections();
            setConnectionFormPrefill(null);
          }}
        />
      )}

      {/* Collection sharing — the member picker (edit) / new collection (create) */}
      {membersCollectionId && (
        <MemberPicker
          mode="edit"
          collectionId={membersCollectionId}
          initialName={
            conns.connections.find((c) => c.collectionId === membersCollectionId)?.collectionName ??
            conns.writableCollections?.find((c) => c.id === membersCollectionId)?.name ??
            ''
          }
          onClose={() => setMembersCollectionId(null)}
          onSaved={fetchConnections}
        />
      )}
      {boardCollectionId &&
        conns.readBoard &&
        conns.saveBoard &&
        (() => {
          const col = conns.collections?.find((c) => c.id === boardCollectionId);
          return (
            <BoardModal
              collectionId={boardCollectionId}
              collectionName={col?.name ?? ''}
              memberCount={col?.memberCount ?? 1}
              isPersonal={col?.isPersonal ?? false}
              shared={isServerContext}
              canWrite={col?.role === 'owner' || col?.role === 'editor'}
              readBoard={conns.readBoard}
              saveBoard={conns.saveBoard}
              onClose={() => setBoardCollectionId(null)}
            />
          );
        })()}
      {/* Creating a collection: on a server it starts with members (MemberPicker, which
          seals the keys to them); in a vault there is nobody to add, so it is the plain
          name/colour form and the core wraps the keys with the master key (ADR 0018). */}
      {showNewCollection &&
        (() => {
          const close = () => {
            setShowNewCollection(false);
            setPendingCollectionFolder(null);
          };
          const placeInFolder = (id: string) => {
            if (pendingCollectionFolder) tree.moveCollection(id, pendingCollectionFolder);
          };
          if (isServerContext) {
            return (
              <MemberPicker
                mode="create"
                onClose={close}
                onSaved={fetchConnections}
                onCreated={placeInFolder}
              />
            );
          }
          const create = conns.createCollection;
          if (!create) return null;
          return (
            <CollectionEditDialog
              onClose={close}
              onSaved={fetchConnections}
              onPersist={async (name, color, hc) => {
                placeInFolder(await create(name, color, hc));
              }}
            />
          );
        })()}
      {folderDialog && (
        <CollectionFolderDialog
          collectionId={folderDialog.collectionId}
          collectionName={
            conns.collections?.find((c) => c.id === folderDialog.collectionId)?.name ??
            openCollectionName
          }
          parentPath={folderDialog.parentPath}
          renamePath={folderDialog.renamePath}
          initialName={folderDialog.initialName}
          initialColor={folderDialog.initialColor}
          onClose={() => setFolderDialog(null)}
          onSaved={fetchConnections}
          onPersist={conns.saveFolder}
        />
      )}
      {deleteSubfolder && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4"
          onClick={() => setDeleteSubfolder(null)}
        >
          <div
            className="w-full max-w-sm rounded-lg border border-border bg-card p-5 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="mb-2 text-lg font-semibold">
              {t('ws.deleteFolderTitle', { name: deleteSubfolder.path.split('/').pop() ?? '' })}
            </h3>
            <p className="mb-4 text-sm text-muted-foreground">
              {isServerContext ? t('ws.deleteSubfolderWhyShared') : t('ws.deleteSubfolderWhy')}
            </p>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setDeleteSubfolder(null)}
                className="rounded-md border border-border px-4 py-2 text-sm hover:bg-muted"
              >
                {t('dlg.cancel')}
              </button>
              <button
                onClick={async () => {
                  const target = deleteSubfolder;
                  setDeleteSubfolder(null);
                  try {
                    if (conns.deleteFolder) {
                      await conns.deleteFolder(target.collectionId, target.path);
                    } else {
                      if (!serverKeys.publicKey || !serverKeys.privateKey) return;
                      await deleteCollectionFolder(
                        target.collectionId,
                        serverKeys.publicKey,
                        serverKeys.privateKey,
                        target.path,
                      );
                    }
                    await fetchConnections();
                  } catch (err) {
                    console.error('Failed to delete folder:', err);
                  }
                }}
                className="rounded-md bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700"
              >
                {t('dlg.delete')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Top-level personal folders (ADR 0016 view hierarchy) */}
      {libraryFolderEdit && (
        <LibraryFolderDialog
          initialName={libraryFolderEdit.id ? libraryFolderEdit.name : undefined}
          initialColor={libraryFolderEdit.color}
          onClose={() => setLibraryFolderEdit(null)}
          onSave={(name, color) =>
            libraryFolderEdit.id
              ? tree.renameFolder(libraryFolderEdit.id, name, color)
              : tree.createFolder(name, color, libraryFolderEdit.parent ?? null)
          }
        />
      )}
      {moveCollectionTarget && (
        <MoveToFolderDialog
          collectionName={moveCollectionTarget.name}
          folders={tree.folders}
          current={tree.placement[moveCollectionTarget.id] ?? null}
          onClose={() => setMoveCollectionTarget(null)}
          onPick={(folderId) => tree.moveCollection(moveCollectionTarget.id, folderId)}
        />
      )}
      {moveMachineTarget && (
        <MoveMachineDialog
          machineName={moveMachineTarget.name}
          currentFolder={moveMachineTarget.folder ?? ''}
          folderPaths={folderPathsForMachine(moveMachineTarget)}
          rootLabel={moveMachineTarget.collectionId ? t('ws.collectionRoot') : t('ws.noFolder')}
          onClose={() => setMoveMachineTarget(null)}
          onPick={async (folder) => {
            await conns.update({ id: moveMachineTarget.id, folder });
            await fetchConnections();
          }}
        />
      )}
      {deleteFolderTarget && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4"
          onClick={() => setDeleteFolderTarget(null)}
        >
          <div
            className="w-full max-w-sm rounded-lg border border-border bg-card p-5 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="mb-2 text-lg font-semibold">
              {t('ws.deleteFolderTitle', { name: deleteFolderTarget.name })}
            </h3>
            <p className="mb-4 text-sm text-muted-foreground">{t('ws.removeFolderWhy')}</p>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setDeleteFolderTarget(null)}
                className="rounded-md border border-border px-4 py-2 text-sm hover:bg-muted"
              >
                {t('dlg.cancel')}
              </button>
              <button
                onClick={() => {
                  tree.deleteFolder(deleteFolderTarget.id);
                  setDeleteFolderTarget(null);
                }}
                className="rounded-md bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700"
              >
                {t('dlg.delete')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Create / rename collection dialog (ADR 0016) */}
      {collectionEdit && (
        <CollectionEditDialog
          collectionId={collectionEdit.id}
          initialName={collectionEdit.name}
          initialColor={collectionEdit.color}
          initialHc={collectionEdit.hc}
          onClose={() => setCollectionEdit(null)}
          onSaved={fetchConnections}
          // No vocabulary on this path, so nothing is sent for it and the stored words
          // are kept — the words are declared in the label manager (Settings → Labels),
          // where a scope selector replaces what used to be a second editor here.
          onPersist={
            conns.renameCollection && collectionEdit.id
              ? (name, color, hc) => conns.renameCollection!(collectionEdit.id!, name, color, hc)
              : undefined
          }
        />
      )}

      {/* Delete collection confirmation (ADR 0016) */}
      {deleteCollectionTarget && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4"
          onClick={() => setDeleteCollectionTarget(null)}
        >
          <div
            className="w-full max-w-sm rounded-lg border border-border bg-card p-5 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="mb-2 text-lg font-semibold">
              {t('ws.deleteCollTitle', { name: deleteCollectionTarget.name })}
            </h3>
            <p className="mb-4 text-sm text-muted-foreground">
              {isServerContext ? t('ws.deleteCollWhyShared') : t('ws.deleteCollWhy')}
            </p>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setDeleteCollectionTarget(null)}
                className="rounded-md border border-border px-4 py-2 text-sm hover:bg-muted"
              >
                {t('dlg.cancel')}
              </button>
              <button
                onClick={handleDeleteCollectionConfirmed}
                className="rounded-md bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700"
              >
                {t('dlg.delete')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Confirmation Dialog */}
      {showDeleteConfirm && connectionToDelete && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
          <div className="mx-4 w-full max-w-md rounded-lg bg-background p-6 shadow-xl">
            <h2 className="mb-4 text-xl font-bold">{t('connections.delete')}</h2>
            <p className="mb-6 text-sm text-muted-foreground">{t('connections.deleteConfirm')}</p>
            <p className="mb-6 font-medium">{connectionToDelete.name}</p>
            <div className="flex justify-end gap-3">
              <button
                onClick={() => {
                  setShowDeleteConfirm(false);
                  setConnectionToDelete(null);
                }}
                className="rounded bg-secondary px-4 py-2 font-medium text-secondary-foreground hover:bg-secondary/80"
              >
                {t('connections.cancel')}
              </button>
              <button
                onClick={confirmDelete}
                className="rounded bg-red-500 px-4 py-2 font-medium text-white hover:bg-red-600"
              >
                {t('connections.delete')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Settings Modal — local mode only. In a server session AccountsShell renders it (once,
          above the pages) since it drives the same global store. */}
      {paletteOpen && (
        <CommandPalette
          // Keyed on the scope: `layouts.launch` run from the palette closes it and opens it
          // narrowed in the same render, and only a remount starts it on an empty query.
          key={paletteOpen}
          onClose={() => setPaletteOpen(false)}
          machines={conns.connections ?? []}
          onConnect={(m) => void handleConnect(m)}
          layouts={layoutsAvailable ? layoutsFromFile : []}
          onLaunchLayout={(layout) => void handleApplyLayout(layout)}
          snippetSession={focusedSession()?.id ?? null}
          scope={paletteOpen === 'layouts' ? 'layouts' : undefined}
        />
      )}
      {savingLayout && (
        <SaveLayoutDialog
          initialName={activeSavable?.name ?? ''}
          tabCount={savableTabs.length}
          quickCount={quickPanes}
          onAccount={layoutsSupport === 'account'}
          path={layoutsPath}
          onSave={handleSaveLayout}
          onClose={() => setSavingLayout(false)}
        />
      )}
      {cheatsheetOpen && <ShortcutsCheatsheet onClose={() => setCheatsheetOpen(false)} />}

      {snippetsFor && (
        <SnippetsModal
          sessionId={snippetsFor.sessionId}
          paneLabel={snippetsFor.label}
          onClose={() => setSnippetsFor(null)}
        />
      )}

      {showSettings && !identity && (
        <Settings
          onClose={() => setShowSettings(false)}
          connections={conns.connections ?? []}
          libraryReadable={!isLocked}
        />
      )}

      {/* A COLLECTION'S OWN WORDS, on the collection — in both shells, because a
          collection belongs to its members whether a server is in the picture or not. The
          instance's list is the half that moves (Settings locally, the admin console on a
          server), and it shows here as inherited: visible, not editable, so nobody
          declares `pci` a second time. */}
      {labelsCollection && (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-4"
          onClick={() => setLabelsCollection(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={t('labels.field')}
            className="max-h-[80vh] w-full max-w-3xl overflow-auto rounded-lg border border-border bg-card p-5 shadow-xl"
            onClick={(e) => e.stopPropagation()}
            data-testid="collection-labels-dialog"
          >
            <div className="mb-3 flex items-center gap-2">
              <h3 className="text-lg font-semibold">{t('labels.field')}</h3>
              <span className="truncate text-sm text-muted-foreground">
                {(conns.collections ?? []).find((c) => c.id === labelsCollection)?.name ?? ''}
              </span>
              <span className="flex-1" />
              <button
                type="button"
                onClick={() => setLabelsCollection(null)}
                className="rounded-md border border-border px-2.5 py-1 text-xs"
                data-testid="collection-labels-close"
              >
                {t('dlg.close')}
              </button>
            </div>
            <LabelManager targets={collectionLabelTargets} inherited={instanceWords} />
          </div>
        </div>
      )}

      {/* Quick SSH Modal */}
      {/* Copies between panes, followed while they run (ADR 0034). */}
      <TransfersPanel />

      {/* Raised by `askSecret` from wherever a connection is opened (ADR 0024 §4).
          Mounted once, like the create-vault dialog, for the same reason. */}
      <SecretPrompt />

      {showQuickSSH && (
        <QuickSSHModal
          onClose={() => setShowQuickSSH(false)}
          onConnected={handleQuickSSHConnected}
          collectionTargets={conns.writableCollections}
          onSaveToCollection={conns.create}
        />
      )}

      {/* SSH host-key confirmation (strict mode) */}
      {hostKeyPrompt && (
        <HostKeyModal
          prompt={hostKeyPrompt}
          busy={hostKeyBusy}
          onAccept={handleAcceptHostKey}
          onReject={handleRejectHostKey}
        />
      )}

      {kbdChallenge && (
        <KbdInteractiveModal
          challenge={kbdChallenge}
          busy={kbdBusy}
          onSubmit={handleKbdSubmit}
          onCancel={handleKbdCancel}
        />
      )}

      {/* Port forwarding panel for a machine */}
      {forwardTarget && (
        <PortForwardModal
          connection={forwardTarget}
          onPersist={async (forwards) => {
            await conns.update({ id: forwardTarget.id, forwards });
            setForwardTarget((prev) => (prev ? { ...prev, forwards } : prev));
            fetchConnections();
          }}
          onStart={conns.startForward && ((f) => conns.startForward!(forwardTarget, f))}
          onClose={() => setForwardTarget(null)}
        />
      )}

      {/* Pre-connect hook: runs a local command before opening SSH */}
      {preconnectPrompt && preconnectPrompt.conn.preconnect && (
        <PreconnectModal
          command={preconnectPrompt.conn.preconnect}
          connectionName={preconnectPrompt.conn.name}
          onSuccess={() => {
            const settle = preconnectPrompt.settle;
            setPreconnectPrompt(null);
            settle(true);
          }}
          onCancel={() => {
            const settle = preconnectPrompt.settle;
            setPreconnectPrompt(null);
            settle(false);
          }}
        />
      )}

      {/* Import SSH Config Modal */}
      {showImportSSH &&
        (isServerContext ? (
          // Server context: no server-side file paths — paste the config, parse it
          // in the browser, and import the chosen hosts into a collection (ADR 0016).
          <ImportSSHPasteModal
            collectionTargets={conns.writableCollections ?? []}
            defaultCollectionId={importCollectionId}
            create={conns.create}
            onClose={() => {
              setShowImportSSH(false);
              setImportCollectionId(null);
            }}
            onImported={(count) => {
              fetchConnections();
              setToastType('success');
              setToastMessage(t('ws.importedMachines', { count }));
            }}
          />
        ) : (
          <ImportSSHConfigModal
            collectionTargets={conns.writableCollections ?? []}
            defaultCollectionId={importCollectionId}
            create={conns.create}
            onClose={() => setShowImportSSH(false)}
            onImported={(count) => {
              void conns.refresh();
              setToastType('success');
              setToastMessage(t('ws.importedConnections', { count }));
            }}
          />
        ))}

      {/* Vault picker (ADR 0014 multi-vault): the list of known vaults + new/open. Picking this
          window's vault unlocks it here; a different one opens its own window. */}
      {showVaultPicker && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm"
          onClick={() => setShowVaultPicker(false)}
        >
          <div
            className="relative mx-4 w-full max-w-md rounded-2xl border border-border bg-card p-6 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              onClick={() => setShowVaultPicker(false)}
              aria-label={t('common.close')}
              title={t('common.close')}
              className="absolute right-3 top-3 rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <svg
                className="h-5 w-5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
            <h2 className="text-lg font-semibold">{t('ws.openAVault')}</h2>
            <p className="mt-1 text-sm text-muted-foreground">{t('ws.openAVaultHint')}</p>
            <div className="mt-4 flex flex-col gap-2">
              {lockedVaults.map((v) => {
                const isThisWindow = currentVaultPath != null && v.path === currentVaultPath;
                return (
                  <div
                    key={v.path}
                    className="group flex items-center gap-1 rounded-lg border border-border bg-background pr-1 hover:border-primary"
                  >
                    <button
                      onClick={() => {
                        setShowVaultPicker(false);
                        if (isThisWindow) {
                          setUnlockFromPicker(true);
                          setShowUnlockModal(true);
                        } else requestSwitchContext({ kind: 'local', path: v.path });
                      }}
                      className="flex min-w-0 flex-1 items-center gap-3 rounded-lg px-3 py-2.5 text-left text-sm hover:bg-muted"
                    >
                      {v.icon?.startsWith('data:') ? (
                        <img
                          src={v.icon}
                          alt=""
                          className="h-6 w-6 flex-none rounded object-cover"
                        />
                      ) : (
                        <span className="text-xl leading-none" aria-hidden>
                          {v.icon || '🔒'}
                        </span>
                      )}
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium">{v.label}</span>
                        <span className="block truncate text-xs text-muted-foreground">
                          {v.path}
                        </span>
                      </span>
                      <span className="flex-none text-xs text-muted-foreground">
                        {isThisWindow ? t('unlock.submit') : t('hub.open')}
                      </span>
                    </button>
                    {!isThisWindow && (
                      <button
                        onClick={() => {
                          setShowVaultPicker(false);
                          requestOpenContext({ kind: 'local', path: v.path });
                        }}
                        title={t('ws.openInNewWindow')}
                        aria-label={t('ws.openInNewWindowOf', { name: v.label })}
                        className="flex-none rounded p-1.5 text-muted-foreground opacity-0 transition hover:bg-muted hover:text-foreground group-hover:opacity-100"
                      >
                        <svg
                          className="h-4 w-4"
                          fill="none"
                          viewBox="0 0 24 24"
                          stroke="currentColor"
                          strokeWidth={2}
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            d="M14 3h7v7m0-7l-9 9M10 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-4"
                          />
                        </svg>
                      </button>
                    )}
                    <button
                      onClick={() => setRemoveVault(v)}
                      title={t('ws.removeFromList')}
                      aria-label={t('ws.removeOf', { name: v.label })}
                      className="flex-none rounded p-1.5 text-muted-foreground opacity-0 transition hover:bg-red-500/10 hover:text-red-500 group-hover:opacity-100"
                    >
                      <svg
                        className="h-4 w-4"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                        strokeWidth={2}
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="M4 7h16M9 7V5a2 2 0 012-2h2a2 2 0 012 2v2M6 7l1 13a2 2 0 002 2h6a2 2 0 002-2l1-13"
                        />
                      </svg>
                    </button>
                  </div>
                );
              })}
              <button
                onClick={() => {
                  setShowVaultPicker(false);
                  openCreateVault();
                }}
                className="flex items-center gap-2 rounded-lg border border-dashed border-border px-3 py-2.5 text-left text-sm text-muted-foreground hover:border-primary hover:text-foreground"
              >
                <span aria-hidden>＋</span> {t('ws.newLocalVault')}
              </button>
              <button
                onClick={() => {
                  setShowVaultPicker(false);
                  sendVaultCommand({ type: 'vault-open-file' });
                }}
                className="flex items-center gap-2 rounded-lg border border-dashed border-border px-3 py-2.5 text-left text-sm text-muted-foreground hover:border-primary hover:text-foreground"
              >
                <span aria-hidden>📂</span> {t('ws.openVaultFile')}
              </button>
            </div>
          </div>
        </div>
      )}

      {removeVault && (
        <VaultRemoveDialog vault={removeVault} onClose={() => setRemoveVault(null)} />
      )}

      {showCreateVault && <CreateVaultDialog onClose={() => setShowCreateVault(false)} />}

      {/* Unlock Modal (context-specific, provided by the shell). Closing it returns to the vault
          picker when we came from there, so the user doesn't have to start over. */}
      {showUnlockModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm">
          <div className="mx-4 w-full max-w-lg">
            {auth.renderUnlockModal({
              onClose: () => {
                // Closing a brand-new vault before its password is set: confirm the abandon
                // (and offer to delete the file we just created) instead of silently leaving it.
                if (pendingNewVaultPath) {
                  setAbandonDeleteFile(true);
                  setAbandonNewVault(true);
                  return; // keep the setup modal mounted behind the confirm
                }
                setShowUnlockModal(false);
                if (unlockFromPicker) {
                  setUnlockFromPicker(false);
                  setShowVaultPicker(true);
                }
              },
            })}
          </div>
        </div>
      )}

      {abandonNewVault && pendingNewVaultPath && (
        <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-sm rounded-lg border border-border bg-card p-5 shadow-xl">
            <h3 className="font-semibold">{t('ws.abandonTitle')}</h3>
            <p className="mt-2 text-sm text-muted-foreground">{t('ws.abandonWhy')}</p>
            <p className="mt-1 truncate rounded bg-muted px-2 py-1 font-mono text-xs">
              {pendingNewVaultPath}
            </p>
            <label className="mt-4 flex cursor-pointer items-start gap-2.5 rounded-lg border border-red-500/30 bg-red-500/5 p-3">
              <input
                type="checkbox"
                checked={abandonDeleteFile}
                onChange={(e) => setAbandonDeleteFile(e.target.checked)}
                className="mt-0.5 h-4 w-4 flex-none accent-red-500"
              />
              <span className="min-w-0 text-sm">
                <span className="font-medium text-red-500">{t('ws.deleteFile')}</span>
                <span className="block text-xs text-muted-foreground">{t('ws.deleteFileWhy')}</span>
              </span>
            </label>
            <div className="mt-4 flex justify-end gap-2">
              <button
                onClick={() => setAbandonNewVault(false)}
                className="rounded-md px-3 py-1.5 text-sm hover:bg-muted"
              >
                {t('ws.keepSettingUp')}
              </button>
              <button
                onClick={() => {
                  if (abandonDeleteFile)
                    sendVaultCommand({ type: 'vault-delete', path: pendingNewVaultPath });
                  setAbandonNewVault(false);
                  setShowUnlockModal(false);
                  // Leave the abandoned vault and return to the base workspace on the default vault
                  // (no forced setup) — the shell recreates the default if it was the one abandoned.
                  requestReloadContext();
                }}
                className="rounded-md bg-red-500 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-600"
              >
                {abandonDeleteFile ? t('ws.abandonDelete') : t('ws.abandonKeep')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Toast Notification */}
      {toastMessage && (
        <Toast
          message={toastMessage}
          type={toastType}
          onClose={() => {
            setToastMessage(null);
            setToastAction(undefined);
          }}
          action={toastAction}
        />
      )}

      {/* {t('ws.defaultShell')} Dropdown (Portal) */}
      {showDefaultShellDropdown &&
        createPortal(
          <>
            <div
              className="fixed inset-0 z-[100]"
              onClick={() => setShowDefaultShellDropdown(false)}
            />

            <div
              className="fixed z-[110] min-w-[300px] rounded-md border border-border bg-card shadow-xl"
              style={{
                top: `${defaultShellDropdownPosition.top}px`,
                left: `${defaultShellDropdownPosition.left}px`,
              }}
            >
              <div className="p-2 border-b border-border">
                <p className="text-xs font-medium text-muted-foreground">{t('ws.defaultShell')}</p>
                <p className="text-xs text-muted-foreground/70 mt-1">{t('ws.defaultShellWhy')}</p>
              </div>
              {shells.map((shell, index) => {
                const isInstalled = installedShells.includes(shell.path);
                return (
                  <button
                    key={shell.path}
                    onClick={async () => {
                      if (!isInstalled) {
                        setToastType('error');
                        setToastMessage(`${shell.name} is not installed on this system`);
                        setShowDefaultShellDropdown(false);
                        return;
                      }
                      await updateSettings({ defaultShell: shell.path });
                      setShowDefaultShellDropdown(false);
                      setToastType('success');
                      setToastMessage(`${shell.name} set as default shell`);
                    }}
                    disabled={!isInstalled}
                    className={`w-full flex items-center gap-3 px-3 py-2.5 text-sm text-left transition-colors ${
                      index === 0 ? 'rounded-t-md' : ''
                    } ${index === shells.length - 1 ? 'rounded-b-md' : ''} ${
                      settings.defaultShell === shell.path ? 'bg-primary/10' : ''
                    } ${
                      isInstalled
                        ? 'hover:bg-muted cursor-pointer'
                        : 'opacity-50 cursor-not-allowed'
                    }`}
                    title={!isInstalled ? `${shell.name} is not installed` : ''}
                  >
                    <span className="text-lg">{shell.icon}</span>
                    <div className="flex-1">
                      <div className="flex items-center gap-2">
                        <span className="font-medium">{shell.name}</span>
                        {!isInstalled && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-red-500/20 text-red-500 border border-red-500/30">
                            {t('ws.notInstalled')}
                          </span>
                        )}
                      </div>
                      <span className="text-xs text-muted-foreground">{shell.path}</span>
                    </div>
                    {/* The default is marked, the others are not — and with the mock's ★,
                      a text glyph, rather than ⭐, which is an emoji and therefore the
                      platform's picture rather than this design's mark. */}
                    <span className="text-lg text-yellow-500">
                      {settings.defaultShell === shell.path ? '★' : ''}
                    </span>
                  </button>
                );
              })}
            </div>
          </>,
          document.body,
        )}
    </div>
  );
}
