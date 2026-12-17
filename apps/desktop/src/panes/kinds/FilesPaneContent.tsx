/**
 * A file browser on one side — this computer, one machine, or a list to pick one from —
 * at one path (ADR 0034).
 *
 * The header names the side and changes it in place: a pane is a place to show any
 * machine, not a machine's own window, so two machines face to face are two picks. The
 * actions follow what file managers do: select with a click, Ctrl and Shift; act from the
 * bar above the list, the right-click menu, or the keyboard (Enter, Backspace, Delete, F2,
 * Ctrl+A). Copies run on the server as transfers (`TransfersPanel`), so the bytes never
 * pass through the page, and a drop lands in the folder under the pointer.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from '../../i18n/i18n';
import { useBindingText } from '../../shortcuts/useShortcut';
import type { PaneContentProps } from '../registry';
import type { FilesPaneNode, FilesSide } from '../../types/pane';
import {
  SftpApi,
  crumbs,
  humanSize,
  joinPath,
  modeString,
  parentPath,
  type CopyEnd,
  type OnConflict,
  type CopyTarget,
  type FileEntry,
  type Listing,
} from '../../utils/sftpApi';
import { FilesPanes, FilesSessions, type MountedFilesPane } from '../../utils/filesSessions';
import { isNativeShell } from '../../utils/nativeShell';
import { RiteHttpError } from '../../utils/httpError';
import { Transfers } from '../../utils/transfers';
import { askConfirm } from '../../utils/confirmPrompt';
import {
  ContextMenu,
  EntryIcon,
  PermissionsEditor,
  SideIcon,
  SourceList,
  ToolButton,
  type MenuItem,
} from './FilesParts';

/** What a dragged selection carries, so the pane it is dropped on can aim the copies. */
const FILE_MIME = 'application/x-rite-file';
interface DraggedFiles {
  paneId: string;
  /** Where the items are, so a move can refresh the pane they leave. */
  origin: Landing;
  items: Item[];
}
interface Item {
  from: CopyEnd;
  name: string;
}

type Status =
  | { kind: 'idle' }
  | { kind: 'busy'; label: string }
  | { kind: 'done'; label: string }
  | { kind: 'error'; label: string };

/** A directory on a side: where a transfer lands, or what a move empties. */
interface Landing {
  sideKey: string;
  dir: string;
}
type SendMode = 'copy' | 'move';

type SortKey = 'name' | 'size' | 'modified';

/**
 * Shift held during a drag. Chromium reports the key; WebKitGTK never does, but GTK narrows
 * what the source allowed (`copyMove`) to `move` while Shift is down — and a page that
 * answers `copy` to that has its drop refused.
 */
const isMoveGesture = (e: React.DragEvent) => e.shiftKey || e.dataTransfer.effectAllowed === 'move';

const isDirLike = (e: FileEntry) => e.kind === 'dir' || e.targetIsDir;
const keyOf = (side: FilesSide) =>
  side.kind === 'remote' ? `remote:${side.connectionId}` : side.kind;

/** Date and minutes, in the reader's locale: seconds crowded the name out of a narrow pane. */
const shortDate = (seconds: number) =>
  new Date(seconds * 1000).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function FilesPaneContent(props: PaneContentProps<FilesPaneNode>) {
  // A new side is a new browser: its session, path, selection and history start over.
  return <FilesBrowser key={keyOf(props.node.side)} {...props} />;
}

function FilesBrowser({ node, chrome }: PaneContentProps<FilesPaneNode>) {
  const { t } = useTranslation();
  const zoomChord = useBindingText('pane.zoom');
  const side = node.side;
  const sideKey = keyOf(side);
  const title =
    side.kind === 'local'
      ? t('files.thisComputer')
      : side.kind === 'remote'
        ? side.connectionName
        : t('files.pickSource');

  const [sftpId, setSftpId] = useState<string | undefined>(() => FilesSessions.get(node.id));
  const [listing, setListing] = useState<Listing | null>(null);
  const [opening, setOpening] = useState(side.kind === 'remote' && !FilesSessions.get(node.id));
  const [openError, setOpenError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [anchor, setAnchor] = useState<string | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  const [filter, setFilter] = useState<string | null>(null);
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: 'name', dir: 1 });
  const [history, setHistory] = useState<{ back: string[]; forward: string[] }>({
    back: [],
    forward: [],
  });
  const [editingPath, setEditingPath] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>({ kind: 'idle' });
  const [dropDir, setDropDir] = useState<string | null>(null);
  const [dropMove, setDropMove] = useState(false);
  const [others, setOthers] = useState<MountedFilesPane[]>([]);
  const [sendOpen, setSendOpen] = useState<SendMode | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [permissions, setPermissions] = useState<{ name: string; mode: number } | null>(null);
  /** Copies refused because the names are taken, waiting for one choice for all of them. */
  const [conflict, setConflict] = useState<{
    names: string[];
    resolve: (policy: OnConflict) => void;
  } | null>(null);
  /** A name being typed in place: a new folder, a new file, or the selected entry's new name. */
  const [naming, setNaming] = useState<{
    mode: 'mkdir' | 'touch' | 'rename';
    value: string;
  } | null>(null);
  const [width, setWidth] = useState(0);
  const wide = width >= 560;
  // Room to name the actions beside their icons: the toolbar's, and the selection's.
  const namedTools = width >= 720;
  const namedActions = width >= 460;
  const fileInput = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const dir = listing?.path ?? node.startPath ?? '';

  // Room for the permissions column, or not: measured, since a pane is any width.
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const load = useCallback(
    async (path?: string) => {
      try {
        const next =
          side.kind === 'local'
            ? await SftpApi.localList(path)
            : sftpId
              ? await SftpApi.list(sftpId, path)
              : null;
        if (!next) return false;
        setListing(next);
        setSelected([]);
        setAnchor(null);
        return true;
      } catch (e) {
        setStatus({ kind: 'error', label: message(e) });
        return false;
      }
    },
    [side.kind, sftpId],
  );

  /** Go somewhere: what Back returns from. */
  const navigate = async (path: string) => {
    const from = listing?.path;
    if (path === from) return;
    if (await load(path)) {
      if (from) setHistory((h) => ({ back: [...h.back, from], forward: [] }));
      setFilter(null);
    }
  };
  const goBack = async () => {
    const to = history.back[history.back.length - 1];
    if (!to || !listing) return;
    const from = listing.path;
    if (await load(to))
      setHistory((h) => ({ back: h.back.slice(0, -1), forward: [from, ...h.forward] }));
  };
  const goForward = async () => {
    const to = history.forward[0];
    if (!to || !listing) return;
    const from = listing.path;
    if (await load(to))
      setHistory((h) => ({ back: [...h.back, from], forward: h.forward.slice(1) }));
  };
  const goUp = () => listing && void navigate(parentPath(listing.path));

  // Open the session once, for a remote pane; a local pane lists straight away.
  const open = useCallback(async () => {
    if (side.kind !== 'remote') return;
    setOpening(true);
    setOpenError(null);
    try {
      const id = await FilesSessions.open(node.id, () =>
        FilesSessions.openMachine(side.connectionId),
      );
      setSftpId(id);
    } catch (e) {
      setOpenError(message(e));
    } finally {
      setOpening(false);
    }
  }, [side, node.id]);

  // A host key trusted in the modal: a pane that failed on it opens again on its own.
  useEffect(() => {
    if (!openError) return;
    const retry = () => void open();
    window.addEventListener('rite-host-key-accepted', retry);
    return () => window.removeEventListener('rite-host-key-accepted', retry);
  }, [openError, open]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- async initial load
    if (side.kind === 'remote' && !sftpId) void open();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- async initial load
    if (side.kind === 'local' || sftpId) void load(node.startPath);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sftpId]);

  // Tell the other panes where this one is, and keep a list of them for "Copy to".
  useEffect(() => {
    if (!listing) return;
    FilesPanes.update({ paneId: node.id, title, sideKey, sftpId, dir: listing.path });
  }, [listing, node.id, title, sideKey, sftpId]);
  useEffect(() => {
    const refresh = () => setOthers(FilesPanes.all().filter((p) => p.paneId !== node.id));
    refresh();
    const off = FilesPanes.subscribe(refresh);
    return () => {
      off();
      FilesPanes.remove(node.id);
    };
  }, [node.id]);

  // Another pane wrote into the directory this one shows: reload it.
  useEffect(() => {
    const onChanged = (e: Event) => {
      const d = (e as CustomEvent<{ sideKey: string; dir: string }>).detail;
      if (d.sideKey === sideKey && listing && d.dir === listing.path) void load(listing.path);
    };
    window.addEventListener('rite-files-changed', onChanged);
    return () => window.removeEventListener('rite-files-changed', onChanged);
  }, [sideKey, listing, load]);

  const entries = useMemo(() => {
    const q = filter?.trim().toLowerCase() ?? '';
    const shown = (listing?.entries ?? []).filter(
      (e) => (showHidden || !e.name.startsWith('.')) && (!q || e.name.toLowerCase().includes(q)),
    );
    const value = (e: FileEntry) =>
      sort.key === 'size' ? e.size : sort.key === 'modified' ? (e.modified ?? 0) : 0;
    // Folders first, whatever the order: the way every file manager lists them.
    return [...shown].sort((a, b) => {
      const d = Number(isDirLike(b)) - Number(isDirLike(a));
      if (d !== 0) return d;
      const by =
        sort.key === 'name'
          ? a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
          : value(a) - value(b) || a.name.localeCompare(b.name);
      return by * sort.dir;
    });
  }, [listing, showHidden, filter, sort]);

  const chosen = entries.filter((e) => selected.includes(e.name));
  const single = chosen.length === 1 ? chosen[0] : null;

  const endFor = (name: string): CopyEnd | null =>
    side.kind === 'local'
      ? { side: 'local', path: joinPath(dir, name) }
      : sftpId
        ? { side: 'remote', sftpId, path: joinPath(dir, name) }
        : null;

  const targetFor = (pane: { sideKey: string; sftpId?: string; dir: string }): CopyTarget | null =>
    pane.sideKey === 'local'
      ? { side: 'local', dir: pane.dir }
      : pane.sftpId
        ? { side: 'remote', sftpId: pane.sftpId, dir: pane.dir }
        : null;

  const itemsOf = (names: string[]): Item[] =>
    names.flatMap((name) => {
      const from = endFor(name);
      return from ? [{ from, name }] : [];
    });

  /**
   * Copy or move, in the background (`TransfersPanel` follows them). The names already
   * taken there are asked about once, together: replace, keep both, or skip.
   *
   * A move on one machine is a rename the server does at once; between two it is a copy,
   * and the original goes only after the whole copy has landed. Either way the pane the
   * items leave (`origin`) is refreshed when it is done.
   */
  const copyMany = async (
    items: Item[],
    target: CopyTarget,
    targetKey: string,
    policy: OnConflict = 'ask',
    mode: SendMode = 'copy',
    origin?: Landing,
  ) => {
    setConflict(null);
    const taken: Item[] = [];
    let started = 0;
    let moved = 0;
    for (const item of items) {
      try {
        const r = await SftpApi.startTransfer(item.from, target, policy, mode);
        if (r.id) {
          Transfers.started(
            r.id,
            { sideKey: targetKey, dir: target.dir },
            mode === 'move' ? origin : undefined,
          );
          started++;
        } else if (r.moved) {
          moved++;
        }
      } catch (e) {
        if (e instanceof RiteHttpError && e.status === 409 && policy === 'ask') taken.push(item);
        else setStatus({ kind: 'error', label: message(e) });
      }
    }
    if (moved > 0) {
      FilesPanes.changed(targetKey, target.dir);
      if (origin) FilesPanes.changed(origin.sideKey, origin.dir);
    }
    if (taken.length > 0) {
      setConflict({
        names: taken.map((i) => i.name),
        resolve: (p) => void copyMany(taken, target, targetKey, p, mode, origin),
      });
    }
    const first = items.find(Boolean)!.name;
    if (moved > 0 && started === 0)
      setStatus({
        kind: 'done',
        label:
          moved === 1 ? t('files.moved', { name: first }) : t('files.movedMany', { count: moved }),
      });
    else if (started > 0)
      setStatus({
        kind: 'done',
        label:
          started + moved === 1
            ? t('files.started', { name: first })
            : t('files.startedMany', { count: started + moved }),
      });
  };

  /** Send what is selected to another pane: into the folder it shows. */
  const sendTo = (pane: MountedFilesPane, mode: SendMode = 'copy') => {
    setSendOpen(null);
    const target = targetFor(pane);
    if (target)
      void copyMany(itemsOf(selected), target, pane.sideKey, 'ask', mode, { sideKey, dir });
  };

  /** Run an upload from the page (a browser), asking before it replaces a file. */
  const upload = async (file: File, into: string) => {
    if (!sftpId) return;
    setStatus({ kind: 'busy', label: file.name });
    try {
      try {
        await SftpApi.upload(sftpId, into, file, file.name, false);
      } catch (e) {
        if (!(e instanceof RiteHttpError && e.status === 409)) throw e;
        const replace = await askConfirm({
          title: t('files.replaceAsk', { name: file.name }),
          action: t('files.replace'),
          danger: true,
        });
        if (!replace) {
          setStatus({ kind: 'idle' });
          return;
        }
        await SftpApi.upload(sftpId, into, file, file.name, true);
      }
      setStatus({ kind: 'done', label: t('files.transferred', { name: file.name }) });
      FilesPanes.changed(sideKey, into);
    } catch (e) {
      setStatus({ kind: 'error', label: message(e) });
    }
  };
  const uploadFiles = async (files: FileList | File[], into: string) => {
    for (const file of Array.from(files)) await upload(file, into);
  };

  const enter = (entry: FileEntry) => {
    if (isDirLike(entry)) void navigate(joinPath(dir, entry.name));
  };

  /** The name typed in place: make the folder or the file, or rename the selected entry. */
  const submitName = async () => {
    if (!naming || !canWrite) return;
    const name = naming.value.trim();
    const mode = naming.mode;
    setNaming(null);
    if (!name) return;
    try {
      if (mode === 'mkdir')
        await (sftpId ? SftpApi.mkdir(sftpId, dir, name) : SftpApi.localMkdir(dir, name));
      else if (mode === 'touch')
        await (sftpId ? SftpApi.touch(sftpId, dir, name) : SftpApi.localTouch(dir, name));
      else if (single && name !== single.name)
        await (sftpId
          ? SftpApi.rename(sftpId, joinPath(dir, single.name), name)
          : SftpApi.localRename(joinPath(dir, single.name), name));
      await load(dir);
      setSelected([name]);
      setAnchor(name);
    } catch (e) {
      setStatus({ kind: 'error', label: message(e) });
    }
  };

  const remove = async () => {
    if (chosen.length === 0 || !canWrite) return;
    const title =
      chosen.length > 1
        ? t('files.deleteManyAsk', { count: chosen.length })
        : t(chosen[0].kind === 'dir' ? 'files.deleteDirAsk' : 'files.deleteAsk', {
            name: chosen[0].name,
          });
    if (!(await askConfirm({ title, action: t('files.delete'), danger: true }))) return;
    try {
      for (const entry of chosen) {
        const path = joinPath(dir, entry.name);
        const recursive = entry.kind === 'dir';
        await (sftpId
          ? SftpApi.remove(sftpId, path, recursive)
          : SftpApi.localRemove(path, recursive));
      }
    } catch (e) {
      setStatus({ kind: 'error', label: message(e) });
    }
    await load(dir);
  };

  const applyPermissions = async (mode: number) => {
    if (!permissions) return;
    const path = joinPath(dir, permissions.name);
    setPermissions(null);
    try {
      await (sftpId ? SftpApi.chmod(sftpId, path, mode) : SftpApi.localChmod(path, mode));
      await load(dir);
      setSelected([permissions.name]);
    } catch (e) {
      setStatus({ kind: 'error', label: message(e) });
    }
  };

  const copyPaths = async () => {
    const paths = (chosen.length > 0 ? chosen.map((e) => joinPath(dir, e.name)) : [dir]).join('\n');
    try {
      await navigator.clipboard.writeText(paths);
      setStatus({ kind: 'done', label: t('files.pathCopied') });
    } catch (e) {
      setStatus({ kind: 'error', label: message(e) });
    }
  };

  // ── selection ──────────────────────────────────────────────────────────────────────
  const clickRow = (e: React.MouseEvent, entry: FileEntry) => {
    e.stopPropagation();
    const name = entry.name;
    if (e.shiftKey && anchor) {
      const a = entries.findIndex((x) => x.name === anchor);
      const b = entries.findIndex((x) => x.name === name);
      const [lo, hi] = a < b ? [a, b] : [b, a];
      setSelected(entries.slice(lo, hi + 1).map((x) => x.name));
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      setSelected((s) => (s.includes(name) ? s.filter((x) => x !== name) : [...s, name]));
      setAnchor(name);
      return;
    }
    setSelected([name]);
    setAnchor(name);
  };

  const moveCursor = (delta: number, extend: boolean) => {
    if (entries.length === 0) return;
    const at = anchor ? entries.findIndex((x) => x.name === anchor) : -1;
    const next = Math.max(0, Math.min(entries.length - 1, at < 0 ? 0 : at + delta));
    const name = entries[next].name;
    if (extend && anchor) setSelected((s) => (s.includes(name) ? s : [...s, name]));
    else setSelected([name]);
    setAnchor(name);
    list.current
      ?.querySelector(`[data-name="${CSS.escape(name)}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.target !== e.currentTarget) return; // typing in a field of the pane
    const ctrl = e.ctrlKey || e.metaKey;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      moveCursor(e.key === 'ArrowDown' ? 1 : -1, e.shiftKey);
    } else if (e.key === 'Enter' && single) {
      e.preventDefault();
      enter(single);
    } else if (e.key === 'Backspace' || (e.altKey && e.key === 'ArrowLeft')) {
      e.preventDefault();
      if (e.altKey) void goBack();
      else goUp();
    } else if (e.altKey && e.key === 'ArrowRight') {
      e.preventDefault();
      void goForward();
    } else if (e.key === 'Delete' && chosen.length > 0) {
      e.preventDefault();
      void remove();
    } else if (e.key === 'F2' && single && canWrite) {
      e.preventDefault();
      setNaming({ mode: 'rename', value: single.name });
    } else if (ctrl && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      setSelected(entries.map((x) => x.name));
    } else if (ctrl && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      setFilter((f) => f ?? '');
    } else if (e.key === 'F5' || (ctrl && e.key.toLowerCase() === 'r')) {
      e.preventDefault();
      void load(dir);
    } else if (e.key === 'Escape') {
      setSelected([]);
    }
  };

  // ── drop: a selection from another pane, or files from the operating system ─────────
  // A file manager's drop reaches WebKitGTK as `text/uri-list`; the shell takes it and
  // hands over the paths (`rite-os-drop` below). In a browser it arrives as `Files`.
  const acceptsDrop = (e: React.DragEvent) =>
    e.dataTransfer.types.includes(FILE_MIME) ||
    e.dataTransfer.types.includes('Files') ||
    (isNativeShell() && e.dataTransfer.types.includes('text/uri-list'));

  // Accepted on dragenter as well as dragover: WebKit fires dragover only while the
  // pointer stays on one element, so a drag let go just after crossing into a new row has
  // had a dragenter and nothing else — and the drop is refused unless that accepted it.
  const onDragOver = (e: React.DragEvent, intoDir?: string) => {
    if (!acceptsDrop(e) || !canWrite) return; // a pane being moved: leave it to the chrome
    e.preventDefault();
    e.stopPropagation();
    // Shift moves, as in a file manager; a drop from outside Rite is always a copy.
    const move = isMoveGesture(e) && e.dataTransfer.types.includes(FILE_MIME);
    e.dataTransfer.dropEffect = move ? 'move' : 'copy';
    setDropMove(move);
    setDropDir(intoDir ?? dir);
  };

  const onDrop = (e: React.DragEvent, intoDir?: string) => {
    if (!acceptsDrop(e) || !canWrite) return;
    e.preventDefault();
    e.stopPropagation();
    setDropDir(null);
    const into = intoDir ?? dir;
    const raw = e.dataTransfer.getData(FILE_MIME);
    if (raw) {
      const dragged = JSON.parse(raw) as DraggedFiles;
      if (dragged.paneId === node.id && into === dir) return; // dropped where it came from
      const items = dragged.items.filter(
        (i) => !(dragged.paneId === node.id && joinPath(dir, i.name) === into),
      );
      const target = targetFor({ sideKey, sftpId, dir: into });
      const mode: SendMode = isMoveGesture(e) ? 'move' : 'copy';
      if (target && items.length > 0)
        void copyMany(items, target, sideKey, 'ask', mode, dragged.origin);
      return;
    }
    if (isNativeShell() && e.dataTransfer.types.includes('text/uri-list')) return;
    if (e.dataTransfer.files.length > 0) {
      if (side.kind === 'remote') void uploadFiles(e.dataTransfer.files, into);
      else setStatus({ kind: 'error', label: t('files.localDropLater') });
    }
  };

  /** Paths dropped from the desktop onto this pane: copied into the folder under the pointer. */
  const dropPaths = (paths: string[], into: string) => {
    const target = targetFor({ sideKey, sftpId, dir: into });
    if (!target) return;
    const items = paths.map((path) => ({
      from: { side: 'local', path } as CopyEnd,
      name: path.split('/').pop() || path,
    }));
    void copyMany(items, target, sideKey);
  };
  const dropPathsRef = useRef(dropPaths);
  const dirRef = useRef(dir);
  useEffect(() => {
    dropPathsRef.current = dropPaths;
    dirRef.current = dir;
  });
  useEffect(() => {
    const onOsDrop = (e: Event) => {
      const { paths, x, y } = (e as CustomEvent<{ paths: string[]; x: number; y: number }>).detail;
      const hit = document.elementFromPoint(x, y);
      if (!hit || !root.current?.contains(hit)) return;
      setDropDir(null);
      const into = hit.closest<HTMLElement>('[data-drop-dir]')?.dataset.dropDir ?? dirRef.current;
      dropPathsRef.current(paths, into);
    };
    window.addEventListener('rite-os-drop', onOsDrop);
    return () => window.removeEventListener('rite-os-drop', onOsDrop);
  }, []);

  const onRowDragStart = (e: React.DragEvent, entry: FileEntry) => {
    // Dragging a row of the selection carries the selection; another row, itself alone.
    const names = selected.includes(entry.name) ? selected : [entry.name];
    const items = itemsOf(names);
    if (items.length === 0) {
      e.preventDefault();
      return;
    }
    // No state change here: a re-render during dragstart cancels the drag in WebKitGTK.
    const payload: DraggedFiles = { paneId: node.id, origin: { sideKey, dir }, items };
    e.dataTransfer.setData(FILE_MIME, JSON.stringify(payload));
    e.dataTransfer.effectAllowed = canWrite ? 'copyMove' : 'copy';
    e.stopPropagation();
  };

  // A machine once its session is open; this computer always (its pane exists on the desktop only).
  const canWrite = side.kind === 'local' || !!sftpId;
  const ready = !!listing;
  // The system's file chooser, only where there is no local pane to drag from: in a
  // browser. On the desktop "This computer" sits beside the machine.
  const canUpload = side.kind === 'remote' && !!sftpId && !isNativeShell();
  const canSend = chosen.length > 0 && chosen.every((e) => e.kind === 'file' || e.kind === 'dir');
  // The pane a copy goes to without asking where: the only other one.
  const across = others.length === 1 ? others[0] : null;

  const pick = (next: FilesSide) => {
    setPickerOpen(false);
    if (keyOf(next) !== sideKey) void FilesSessions.switchSide(node.id, next);
  };

  /**
   * "Copy to" / "Move to": straight to the one pane across, or a list when there are
   * several. Copy is the filled button, move the outlined one beside it.
   */
  const sendButton = (mode: SendMode) => (
    <div className="relative flex-none">
      <button
        type="button"
        className={`flex items-center gap-1.5 rounded-md px-2.5 py-0.5 text-xs font-medium hover:opacity-90 ${
          mode === 'copy'
            ? 'bg-primary text-primary-foreground shadow-sm'
            : 'border border-primary/60 text-primary hover:bg-primary/10'
        }`}
        onClick={() =>
          across ? sendTo(across, mode) : setSendOpen((v) => (v === mode ? null : mode))
        }
        data-testid={mode === 'copy' ? 'files-send-to' : 'files-move-to'}
        title={across ? `${across.title} — ${across.dir}` : undefined}
      >
        {across
          ? t(mode === 'copy' ? 'files.copyTo' : 'files.moveTo', { name: across.title })
          : t(mode === 'copy' ? 'files.sendTo' : 'files.moveToMany')}
        <span aria-hidden>→</span>
      </button>
      {sendOpen === mode && !across && (
        <div className="absolute left-0 top-full z-20 mt-1 min-w-[14rem] rounded-md border border-border bg-popover py-1 shadow-lg">
          {others.map((p) => (
            <button
              key={p.paneId}
              type="button"
              className="block w-full truncate px-3 py-1 text-left hover:bg-muted"
              onClick={() => sendTo(p, mode)}
            >
              {p.title} <span className="text-muted-foreground">— {p.dir}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );

  const menuItems = (): MenuItem[] => {
    const items: MenuItem[] = [];
    if (chosen.length > 0) {
      if (single && isDirLike(single))
        items.push({ label: t('files.openFolder'), onClick: () => enter(single), shortcut: '↵' });
      if (canSend)
        for (const p of others)
          items.push({
            label: t('files.copyTo', { name: p.title }),
            onClick: () => sendTo(p),
            testId: 'files-menu-copy',
          });
      if (canSend && canWrite)
        for (const p of others)
          items.push({
            label: t('files.moveTo', { name: p.title }),
            onClick: () => sendTo(p, 'move'),
            testId: 'files-menu-move',
          });
      if (single && !isDirLike(single) && side.kind === 'remote' && !isNativeShell() && sftpId)
        items.push({
          label: t('files.download'),
          onClick: () =>
            void SftpApi.download(sftpId, joinPath(dir, single.name)).catch((e) =>
              setStatus({ kind: 'error', label: message(e) }),
            ),
        });
      items.push(null);
      if (canWrite && single)
        items.push({
          label: t('files.rename'),
          shortcut: 'F2',
          onClick: () => setNaming({ mode: 'rename', value: single.name }),
          testId: 'files-menu-rename',
        });
      if (canWrite && single)
        items.push({
          label: t('files.permissions'),
          onClick: () => setPermissions({ name: single.name, mode: single.permissions ?? 0o644 }),
          testId: 'files-menu-permissions',
        });
      items.push({ label: t('files.copyPath'), onClick: () => void copyPaths() });
      if (canWrite)
        items.push(null, {
          label:
            chosen.length > 1 ? t('files.deleteMany', { count: chosen.length }) : t('files.delete'),
          shortcut: t('files.key.delete'),
          danger: true,
          onClick: () => void remove(),
          testId: 'files-menu-delete',
        });
      return items;
    }
    if (canWrite)
      items.push(
        {
          label: t('files.newFolder'),
          onClick: () => setNaming({ mode: 'mkdir', value: '' }),
          testId: 'files-menu-mkdir',
        },
        {
          label: t('files.newFile'),
          onClick: () => setNaming({ mode: 'touch', value: '' }),
          testId: 'files-menu-touch',
        },
        null,
      );
    items.push(
      { label: t('files.refresh'), shortcut: 'F5', onClick: () => void load(dir) },
      {
        label: t('files.selectAll'),
        shortcut: t('files.key.selectAll'),
        onClick: () => setSelected(entries.map((x) => x.name)),
      },
      { label: t('files.copyPath'), onClick: () => void copyPaths() },
      {
        label: showHidden ? t('files.hideHidden') : t('files.showHidden'),
        onClick: () => setShowHidden((v) => !v),
      },
    );
    return items;
  };

  const openMenu = (e: React.MouseEvent, entry?: FileEntry) => {
    e.preventDefault();
    e.stopPropagation();
    if (!ready) return;
    if (entry && !selected.includes(entry.name)) {
      setSelected([entry.name]);
      setAnchor(entry.name);
    }
    if (!entry) setSelected([]);
    const box = root.current?.getBoundingClientRect();
    setMenu({ x: e.clientX - (box?.left ?? 0), y: e.clientY - (box?.top ?? 0) });
  };

  const sortBy = (key: SortKey) =>
    setSort((s) => (s.key === key ? { key, dir: s.dir === 1 ? -1 : 1 } : { key, dir: 1 }));
  const arrow = (key: SortKey) => (sort.key === key ? (sort.dir === 1 ? ' ↑' : ' ↓') : '');

  return (
    <div
      className="relative flex h-full w-full flex-col bg-card text-sm"
      ref={root}
      data-testid="files-pane"
      data-side={side.kind}
      style={{ pointerEvents: chrome.isDragging ? 'none' : undefined }}
    >
      {/* What this pane shows, and the way to show something else. */}
      <div className="flex items-center gap-1 border-b border-border px-1.5 py-1">
        <div
          draggable
          onDragStart={chrome.onDragStart}
          onDragEnd={chrome.onDragEnd}
          className="cursor-grab px-0.5 text-muted-foreground"
          title={t('files.movePane')}
          aria-hidden
        >
          <svg className="h-4 w-3" viewBox="0 0 12 24" fill="currentColor">
            {[6, 12, 18].map((y) => (
              <g key={y}>
                <circle cx="3.5" cy={y} r="1.3" />
                <circle cx="8.5" cy={y} r="1.3" />
              </g>
            ))}
          </svg>
        </div>
        <div className="relative min-w-0">
          <button
            type="button"
            onClick={() => setPickerOpen((v) => !v)}
            data-testid="files-source-button"
            className="flex min-w-0 items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2 py-0.5 font-medium hover:bg-muted"
            title={t('files.changeSource')}
          >
            <SideIcon local={side.kind === 'local'} />
            <span className="max-w-[14rem] truncate" data-testid="files-title">
              {title}
            </span>
            <svg
              className="h-3 w-3 flex-none text-muted-foreground"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
            >
              <path d="M6 9l6 6 6-6" />
            </svg>
          </button>
          {pickerOpen && (
            <>
              <div className="fixed inset-0 z-20" onClick={() => setPickerOpen(false)} />
              <div className="absolute left-0 top-full z-30 mt-1 flex max-h-80 w-72 flex-col rounded-md border border-border bg-popover shadow-xl">
                <SourceList current={sideKey} onPick={pick} autoFocus />
              </div>
            </>
          )}
        </div>
        <span className="flex-1" />
        {ready && (
          <>
            <ToolButton
              label={t('files.filter')}
              active={filter !== null}
              onClick={() => setFilter((f) => (f === null ? '' : null))}
              testId="files-filter-toggle"
              text={namedTools ? t('files.filter') : undefined}
            >
              <circle cx="11" cy="11" r="7" />
              <path d="M21 21l-4.3-4.3" />
            </ToolButton>
            <ToolButton
              label={showHidden ? t('files.hideHidden') : t('files.showHidden')}
              active={showHidden}
              onClick={() => setShowHidden((v) => !v)}
              text={namedTools ? t('files.hidden') : undefined}
            >
              <path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z" />
              <circle cx="12" cy="12" r="3" />
            </ToolButton>
            {canWrite && (
              <ToolButton
                label={t('files.newFolder')}
                onClick={() => setNaming({ mode: 'mkdir', value: '' })}
                testId="files-mkdir"
                text={namedTools ? t('files.newFolder') : undefined}
              >
                <path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2zM12 11v6M9 14h6" />
              </ToolButton>
            )}
            {canUpload && (
              <>
                <ToolButton
                  label={t('files.uploadFromComputer')}
                  onClick={() => fileInput.current?.click()}
                  text={namedTools ? t('files.upload') : undefined}
                >
                  <path d="M12 16V4M7 9l5-5 5 5M4 20h16" />
                </ToolButton>
                <input
                  ref={fileInput}
                  type="file"
                  multiple
                  hidden
                  data-testid="files-upload-input"
                  onChange={(e) => {
                    if (e.target.files) void uploadFiles(e.target.files, dir);
                    e.target.value = '';
                  }}
                />
              </>
            )}
          </>
        )}
        {chrome.onSplitHorizontal && (
          <ToolButton
            label={t('files.splitRight')}
            onClick={chrome.onSplitHorizontal}
            testId="files-split-right"
            tipEnd
          >
            <rect x="3" y="4" width="18" height="16" rx="2" />
            <path d="M12 4v16" />
          </ToolButton>
        )}
        {chrome.onSplitVertical && (
          <ToolButton
            label={t('files.splitDown')}
            onClick={chrome.onSplitVertical}
            testId="files-split-down"
            tipEnd
          >
            <rect x="3" y="4" width="18" height="16" rx="2" />
            <path d="M3 12h18" />
          </ToolButton>
        )}
        {chrome.onToggleZoom && (
          <ToolButton
            label={
              chrome.zoomed
                ? t('term.unzoom', { chord: zoomChord })
                : t('term.zoom', { chord: zoomChord })
            }
            onClick={chrome.onToggleZoom}
            active={chrome.zoomed}
            testId="pane-zoom"
            tipEnd
          >
            <path
              d={
                chrome.zoomed
                  ? 'M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5'
                  : 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5'
              }
            />
          </ToolButton>
        )}
        <ToolButton label={t('files.close')} onClick={chrome.onClose} tipEnd>
          <path d="M6 6l12 12M18 6L6 18" />
        </ToolButton>
      </div>

      {side.kind === 'pick' ? (
        // Nothing shown yet: the list of what can be, a click away.
        <div className="min-h-0 flex-1 overflow-hidden" data-testid="files-pick">
          <SourceList onPick={pick} autoFocus={node.isFocused} />
        </div>
      ) : (
        <>
          {/* Where it is: back, forward, up, the path (click to type one), refresh. */}
          <div className="flex items-center gap-0.5 border-b border-border px-1.5 py-0.5">
            <ToolButton
              label={t('files.back')}
              onClick={() => void goBack()}
              disabled={history.back.length === 0}
              testId="files-back"
            >
              <path d="M15 18l-6-6 6-6" />
            </ToolButton>
            <ToolButton
              label={t('files.forward')}
              onClick={() => void goForward()}
              disabled={history.forward.length === 0}
              testId="files-forward"
            >
              <path d="M9 18l6-6-6-6" />
            </ToolButton>
            <ToolButton
              label={t('files.up')}
              onClick={goUp}
              disabled={!listing || listing.path === '/'}
              testId="files-up"
            >
              <path d="M12 19V5M5 12l7-7 7 7" />
            </ToolButton>
            {editingPath !== null ? (
              <form
                className="min-w-0 flex-1"
                onSubmit={(e) => {
                  e.preventDefault();
                  const to = editingPath.trim();
                  setEditingPath(null);
                  if (to) void navigate(to);
                }}
              >
                <input
                  autoFocus
                  value={editingPath}
                  data-testid="files-path-input"
                  aria-label={t('files.path')}
                  onChange={(e) => setEditingPath(e.target.value)}
                  onBlur={() => setEditingPath(null)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') setEditingPath(null);
                  }}
                  className="w-full rounded border border-border bg-background px-1.5 py-0.5 font-mono text-xs"
                />
              </form>
            ) : (
              <nav
                className="flex min-w-0 flex-1 cursor-text items-center overflow-x-auto rounded px-1 text-muted-foreground hover:bg-muted/50"
                data-testid="files-path"
                title={t('files.editPath')}
                onClick={(e) => {
                  if (e.target === e.currentTarget && listing) setEditingPath(listing.path);
                }}
              >
                {listing &&
                  crumbs(listing.path).map((c, i) => (
                    <span key={c.path} className="flex flex-none items-center">
                      {i > 1 && <span className="px-0.5">/</span>}
                      <button
                        type="button"
                        className="rounded px-1 hover:bg-muted hover:text-foreground"
                        onClick={() => void navigate(c.path)}
                        data-drop-dir={c.path}
                        onDragEnter={(e) => onDragOver(e, c.path)}
                        onDragOver={(e) => onDragOver(e, c.path)}
                        onDrop={(e) => onDrop(e, c.path)}
                      >
                        {c.label}
                      </button>
                    </span>
                  ))}
                <span
                  className="min-w-4 flex-1 self-stretch"
                  onClick={() => listing && setEditingPath(listing.path)}
                />
              </nav>
            )}
            <ToolButton
              label={t('files.refresh')}
              onClick={() => void load(dir)}
              testId="files-refresh"
              tipEnd
            >
              <path d="M4 4v6h6M20 20v-6h-6M5 15a7 7 0 0012 2M19 9A7 7 0 007 7" />
            </ToolButton>
          </div>

          {filter !== null && (
            <div className="flex items-center gap-2 border-b border-border px-2 py-1">
              <input
                autoFocus
                value={filter}
                data-testid="files-filter"
                placeholder={t('files.filterHere')}
                aria-label={t('files.filter')}
                onChange={(e) => setFilter(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    setFilter(null);
                    list.current?.focus();
                  }
                }}
                className="min-w-0 flex-1 rounded border border-border bg-background px-2 py-0.5"
              />
            </div>
          )}

          {/* A name typed in place: Enter keeps it, Escape drops it. */}
          {naming && (
            <form
              className="flex items-center gap-2 border-b border-border px-2 py-1"
              onSubmit={(e) => {
                e.preventDefault();
                void submitName();
              }}
            >
              <label className="text-muted-foreground" htmlFor={`files-name-${node.id}`}>
                {naming.mode === 'mkdir'
                  ? t('files.newFolderAsk')
                  : naming.mode === 'touch'
                    ? t('files.newFileAsk')
                    : t('files.renameAsk')}
              </label>
              <input
                id={`files-name-${node.id}`}
                data-testid="files-name-input"
                autoFocus
                value={naming.value}
                onChange={(e) => setNaming({ ...naming, value: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    setNaming(null);
                    list.current?.focus();
                  }
                }}
                className="min-w-0 flex-1 rounded border border-border bg-background px-2 py-0.5"
              />
            </form>
          )}

          {permissions && (
            <PermissionsEditor
              name={permissions.name}
              mode={permissions.mode}
              onApply={(m) => void applyPermissions(m)}
              onCancel={() => setPermissions(null)}
            />
          )}

          {/* Actions on the selection. A fixed slot, so selecting a row never moves the
              list under the pointer — a bar that appeared on selection pushed the rows
              down between the two clicks of a double-click. */}
          <div className="h-8 flex-none border-b border-border bg-muted/40">
            {chosen.length > 0 ? (
              <div className="flex h-full items-center gap-1 px-2" data-testid="files-actions">
                <span className="mr-1 min-w-0 truncate text-muted-foreground">
                  {single ? single.name : t('files.selectedCount', { count: chosen.length })}
                </span>
                {canSend && others.length > 0 && sendButton('copy')}
                {canSend && canWrite && others.length > 0 && sendButton('move')}
                <span className="flex-1" />
                {canWrite && single && (
                  <ToolButton
                    label={t('files.rename')}
                    onClick={() => setNaming({ mode: 'rename', value: single.name })}
                    testId="files-rename"
                    text={namedActions ? t('files.rename') : undefined}
                  >
                    <path d="M4 20h4L19 9l-4-4L4 16zM13 7l4 4" />
                  </ToolButton>
                )}
                {canWrite && single && (
                  <ToolButton
                    label={t('files.permissions')}
                    onClick={() =>
                      setPermissions({ name: single.name, mode: single.permissions ?? 0o644 })
                    }
                    testId="files-chmod"
                    text={namedActions ? t('files.permissions') : undefined}
                  >
                    <rect x="5" y="11" width="14" height="10" rx="2" />
                    <path d="M8 11V7a4 4 0 018 0v4" />
                  </ToolButton>
                )}
                {canWrite && (
                  <ToolButton
                    label={t('files.delete')}
                    onClick={() => void remove()}
                    testId="files-delete"
                    danger
                    tipEnd
                    text={namedActions ? t('files.delete') : undefined}
                  >
                    <path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" />
                  </ToolButton>
                )}
              </div>
            ) : (
              <div
                className="flex h-full items-center truncate px-2 text-xs text-muted-foreground"
                title={t('files.hint')}
              >
                <span className="truncate">{t('files.hint')}</span>
              </div>
            )}
          </div>

          {/* The listing, which is also where a drop lands. */}
          <div
            ref={list}
            tabIndex={0}
            className={`relative min-h-0 flex-1 overflow-auto outline-none ${dropDir === dir ? 'ring-2 ring-inset ring-primary' : ''}`}
            onDragEnter={(e) => onDragOver(e)}
            onDragOver={(e) => onDragOver(e)}
            onDragLeave={() => setDropDir(null)}
            onDrop={(e) => onDrop(e)}
            onClick={() => setSelected([])}
            onContextMenu={(e) => openMenu(e)}
            onKeyDown={onKeyDown}
            data-testid="files-list"
          >
            {opening && <p className="p-4 text-muted-foreground">{t('files.connecting')}</p>}
            {openError && (
              <div className="p-4">
                <p className="mb-2 text-destructive" data-testid="files-open-error">
                  {/Disconnect/i.test(openError) ? t('files.hostKeyWait') : openError}
                </p>
                <button
                  type="button"
                  className="rounded-md border border-border px-3 py-1 hover:bg-muted"
                  onClick={() => void open()}
                >
                  {t('files.retry')}
                </button>
              </div>
            )}
            {listing && (
              <table className="w-full table-fixed">
                <thead className="sticky top-0 z-10 bg-card text-xs text-muted-foreground">
                  <tr>
                    <SortHeader
                      label={t('files.name') + arrow('name')}
                      onClick={() => sortBy('name')}
                    />
                    <SortHeader
                      label={t('files.size') + arrow('size')}
                      onClick={() => sortBy('size')}
                      className="w-20 text-right"
                    />
                    <SortHeader
                      label={t('files.modified') + arrow('modified')}
                      onClick={() => sortBy('modified')}
                      className="w-36 text-right"
                    />
                    {wide && (
                      <th className="w-24 px-2 py-1 text-right font-normal">
                        {t('files.permissions')}
                      </th>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {entries.map((entry) => {
                    const path = joinPath(dir, entry.name);
                    const isDir = isDirLike(entry);
                    const on = selected.includes(entry.name);
                    return (
                      <tr
                        key={entry.name}
                        data-testid="files-row"
                        data-name={entry.name}
                        data-selected={on || undefined}
                        draggable
                        onDragStart={(e) => onRowDragStart(e, entry)}
                        data-drop-dir={isDir ? path : undefined}
                        onDragEnter={isDir ? (e) => onDragOver(e, path) : undefined}
                        onDragOver={isDir ? (e) => onDragOver(e, path) : undefined}
                        onDrop={isDir ? (e) => onDrop(e, path) : undefined}
                        onClick={(e) => clickRow(e, entry)}
                        onDoubleClick={() => enter(entry)}
                        onContextMenu={(e) => openMenu(e, entry)}
                        className={`cursor-default select-none ${on ? 'bg-primary/15' : 'hover:bg-muted/60'} ${
                          dropDir === path ? 'ring-2 ring-inset ring-primary' : ''
                        }`}
                      >
                        <td className="truncate px-2 py-0.5" title={entry.name}>
                          <EntryIcon dir={isDir} link={entry.kind === 'symlink'} />
                          {entry.name}
                        </td>
                        <td className="whitespace-nowrap px-2 py-0.5 text-right tabular-nums text-muted-foreground">
                          {isDir ? '' : humanSize(entry.size)}
                        </td>
                        <td className="whitespace-nowrap px-2 py-0.5 text-right tabular-nums text-muted-foreground">
                          {entry.modified ? shortDate(entry.modified) : ''}
                        </td>
                        {wide && (
                          <td className="whitespace-nowrap px-2 py-0.5 text-right font-mono text-xs text-muted-foreground">
                            {entry.permissions != null ? modeString(entry.permissions) : ''}
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
            {listing && entries.length === 0 && (
              <p className="p-4 text-muted-foreground">
                {filter ? t('files.noMatch') : t('files.empty')}
              </p>
            )}
            {dropDir && (
              <div className="pointer-events-none absolute bottom-2 left-1/2 -translate-x-1/2 rounded-md bg-primary px-3 py-1 text-xs text-primary-foreground shadow">
                {t(dropMove ? 'files.dropMoveInto' : 'files.dropInto', { path: dropDir })}
              </div>
            )}
          </div>

          {/* Names already taken: one question for all of them, before anything is written. */}
          {conflict && (
            <div
              data-testid="files-conflict"
              className="flex flex-wrap items-center gap-2 border-t border-border bg-muted/40 px-2 py-1.5 text-xs"
            >
              <span className="min-w-0 flex-1 truncate">
                {conflict.names.length === 1
                  ? t('files.conflictTitle', { name: conflict.names[0] })
                  : t('files.conflictMany', { count: conflict.names.length })}
              </span>
              <button
                type="button"
                className="rounded px-2 py-0.5 text-destructive hover:bg-muted"
                onClick={() => conflict.resolve('replace')}
              >
                {t('files.replace')}
              </button>
              <button
                type="button"
                className="rounded px-2 py-0.5 hover:bg-muted"
                onClick={() => conflict.resolve('keepBoth')}
              >
                {t('files.keepBoth')}
              </button>
              <button
                type="button"
                className="rounded px-2 py-0.5 hover:bg-muted"
                onClick={() => setConflict(null)}
              >
                {t('files.skip')}
              </button>
            </div>
          )}

          {/* How many entries, how many chosen, and the last thing that happened. */}
          <div className="flex items-center gap-3 border-t border-border px-2 py-0.5 text-xs text-muted-foreground">
            {listing && (
              <span className="flex-none" data-testid="files-count">
                {entries.length === 1
                  ? t('files.itemOne')
                  : t('files.itemsCount', { count: entries.length })}
              </span>
            )}
            {status.kind !== 'idle' && (
              <span
                data-testid="files-status"
                data-status={status.kind}
                className={`min-w-0 flex-1 truncate ${status.kind === 'error' ? 'text-destructive' : ''}`}
                title={status.kind === 'busy' ? undefined : status.label}
              >
                {status.kind === 'busy'
                  ? t('files.transferring', { name: status.label })
                  : status.label}
              </span>
            )}
          </div>
        </>
      )}

      {menu && (
        <ContextMenu x={menu.x} y={menu.y} items={menuItems()} onClose={() => setMenu(null)} />
      )}
    </div>
  );
}

function SortHeader({
  label,
  onClick,
  className = 'text-left',
}: {
  label: string;
  onClick: () => void;
  className?: string;
}) {
  return (
    <th className={`px-2 py-1 font-normal ${className}`}>
      <button type="button" className="hover:text-foreground" onClick={onClick}>
        {label}
      </button>
    </th>
  );
}
