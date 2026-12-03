/**
 * A file browser on one side — this computer or one machine — at one path (ADR 0034).
 *
 * Transfers are aimed at the directory a pane shows: a row dragged onto another files
 * pane lands in the directory it shows, or in the directory row it is dropped on; files
 * dropped from the operating system onto a remote pane are uploaded there. A copy runs on
 * the server (`/api/files/copy`), so the bytes never pass through the page.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from '../../i18n/i18n';
import type { PaneContentProps } from '../registry';
import type { FilesPaneNode } from '../../types/pane';
import {
  SftpApi,
  crumbs,
  humanSize,
  joinPath,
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

/** What a dragged row carries, so the pane it is dropped on can aim a copy. */
const FILE_MIME = 'application/x-rite-file';
interface DraggedFile {
  paneId: string;
  from: CopyEnd;
  name: string;
}

type Status =
  | { kind: 'idle' }
  | { kind: 'busy'; label: string }
  | { kind: 'done'; label: string }
  | { kind: 'error'; label: string };

const isDirLike = (e: FileEntry) => e.kind === 'dir' || e.targetIsDir;

/** Date and minutes, in the reader's locale: seconds crowded the name out of a narrow pane. */
const shortDate = (seconds: number) =>
  new Date(seconds * 1000).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function FilesPaneContent({ node, chrome }: PaneContentProps<FilesPaneNode>) {
  const { t } = useTranslation();
  const side = node.side;
  const sideKey = side.kind === 'local' ? 'local' : `remote:${side.connectionId}`;
  const title = side.kind === 'local' ? t('files.thisComputer') : side.connectionName;

  const [sftpId, setSftpId] = useState<string | undefined>(() => FilesSessions.get(node.id));
  const [listing, setListing] = useState<Listing | null>(null);
  const [opening, setOpening] = useState(side.kind === 'remote' && !FilesSessions.get(node.id));
  const [openError, setOpenError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  const [status, setStatus] = useState<Status>({ kind: 'idle' });
  const [dropDir, setDropDir] = useState<string | null>(null);
  const [others, setOthers] = useState<MountedFilesPane[]>([]);
  const [sendOpen, setSendOpen] = useState(false);
  /** A name being typed in place: a new folder, or the selected entry's new name. */
  /** A copy refused because the name is taken, waiting for the person's choice. */
  const [conflict, setConflict] = useState<{
    name: string;
    resolve: (policy: OnConflict) => void;
  } | null>(null);
  const [naming, setNaming] = useState<{ mode: 'mkdir' | 'rename'; value: string } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const dir = listing?.path ?? node.startPath ?? '';

  const load = useCallback(
    async (path?: string) => {
      try {
        const next =
          side.kind === 'local'
            ? await SftpApi.localList(path)
            : sftpId
              ? await SftpApi.list(sftpId, path)
              : null;
        if (!next) return;
        setListing(next);
        setSelected(null);
      } catch (e) {
        setStatus({ kind: 'error', label: message(e) });
      }
    },
    [side.kind, sftpId],
  );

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

  // Tell the other panes where this one is, and keep a list of them for "Send to".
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

  const entries = useMemo(
    () => (listing?.entries ?? []).filter((e) => showHidden || !e.name.startsWith('.')),
    [listing, showHidden],
  );
  const selectedEntry = entries.find((e) => e.name === selected) ?? null;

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

  /** Run a transfer, asking before it replaces a file that is already there. */
  const transfer = async (
    label: string,
    run: (overwrite: boolean) => Promise<unknown>,
    done: () => void,
  ) => {
    setStatus({ kind: 'busy', label });
    try {
      try {
        await run(false);
      } catch (e) {
        if (e instanceof RiteHttpError && e.status === 409) {
          const replace = await askConfirm({
            title: t('files.replaceAsk', { name: label }),
            action: t('files.replace'),
            danger: true,
          });
          if (!replace) {
            setStatus({ kind: 'idle' });
            return;
          }
          await run(true);
        } else {
          throw e;
        }
      }
      setStatus({ kind: 'done', label: t('files.transferred', { name: label }) });
      done();
    } catch (e) {
      setStatus({ kind: 'error', label: message(e) });
    }
  };

  /**
   * Start a copy in the background (`TransfersPanel` follows it). A taken name asks once,
   * here in the pane: replace, keep both, or skip.
   */
  const copyTo = async (
    from: CopyEnd,
    name: string,
    target: CopyTarget,
    targetKey: string,
    onConflict: OnConflict = 'ask',
  ) => {
    setConflict(null);
    try {
      const started = await SftpApi.startTransfer(from, target, onConflict);
      if (started.id) {
        Transfers.started(started.id, { sideKey: targetKey, dir: target.dir });
        setStatus({ kind: 'done', label: t('files.started', { name }) });
      } else {
        setStatus({ kind: 'idle' });
      }
    } catch (e) {
      if (e instanceof RiteHttpError && e.status === 409) {
        setConflict({
          name,
          resolve: (policy) => void copyTo(from, name, target, targetKey, policy),
        });
      } else {
        setStatus({ kind: 'error', label: message(e) });
      }
    }
  };

  const uploadFiles = async (files: FileList | File[], into: string) => {
    if (!sftpId) return;
    for (const file of Array.from(files)) {
      await transfer(
        file.name,
        (overwrite) => SftpApi.upload(sftpId, into, file, file.name, overwrite),
        () => FilesPanes.changed(sideKey, into),
      );
    }
  };

  const enter = (entry: FileEntry) => {
    if (isDirLike(entry)) void load(joinPath(dir, entry.name));
  };

  /** The name typed in place: create the folder, or rename the selected entry. */
  const submitName = async () => {
    if (!naming || !canWrite) return;
    const name = naming.value.trim();
    const mode = naming.mode;
    setNaming(null);
    if (!name) return;
    try {
      if (mode === 'mkdir')
        await (sftpId ? SftpApi.mkdir(sftpId, dir, name) : SftpApi.localMkdir(dir, name));
      else if (selectedEntry && name !== selectedEntry.name)
        await (sftpId
          ? SftpApi.rename(sftpId, joinPath(dir, selectedEntry.name), name)
          : SftpApi.localRename(joinPath(dir, selectedEntry.name), name));
      await load(dir);
    } catch (e) {
      setStatus({ kind: 'error', label: message(e) });
    }
  };

  const remove = async () => {
    if (!selectedEntry || !canWrite) return;
    const recursive = isDirLike(selectedEntry) && selectedEntry.kind === 'dir';
    const ask = recursive ? 'files.deleteDirAsk' : 'files.deleteAsk';
    const sure = await askConfirm({
      title: t(ask, { name: selectedEntry.name }),
      action: t('files.delete'),
      danger: true,
    });
    if (!sure) return;
    try {
      const path = joinPath(dir, selectedEntry.name);
      await (sftpId
        ? SftpApi.remove(sftpId, path, recursive)
        : SftpApi.localRemove(path, recursive));
      await load(dir);
    } catch (e) {
      setStatus({ kind: 'error', label: message(e) });
    }
  };

  // ── drop: a row from another pane, or files from the operating system ────────────
  // A file manager's drop reaches WebKitGTK as `text/uri-list` (paths, no bytes): on the
  // desktop, where this computer's disk is the server's, those paths are copied as
  // transfers, folders included. In a browser it arrives as `Files`, and is uploaded.
  const acceptsDrop = (e: React.DragEvent) =>
    e.dataTransfer.types.includes(FILE_MIME) ||
    e.dataTransfer.types.includes('Files') ||
    (isNativeShell() && e.dataTransfer.types.includes('text/uri-list'));

  const onDragOver = (e: React.DragEvent, intoDir?: string) => {
    if (!acceptsDrop(e)) return; // a pane being moved: leave it to the pane chrome
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
    setDropDir(intoDir ?? dir);
  };

  const onDrop = (e: React.DragEvent, intoDir?: string) => {
    if (!acceptsDrop(e)) return;
    e.preventDefault();
    e.stopPropagation();
    setDropDir(null);
    const into = intoDir ?? dir;
    const raw = e.dataTransfer.getData(FILE_MIME);
    if (raw) {
      const dragged = JSON.parse(raw) as DraggedFile;
      if (dragged.paneId === node.id && into === dir) return; // dropped where it came from
      const target = targetFor({ sideKey, sftpId, dir: into });
      if (target) void copyTo(dragged.from, dragged.name, target, sideKey);
      return;
    }
    // From the desktop's file manager: the shell takes that drop and hands over the paths
    // (`rite-os-drop` below); here it only lit the pane up.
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
    for (const path of paths) {
      void copyTo({ side: 'local', path }, path.split('/').pop() || path, target, sideKey);
    }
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
    const from = endFor(entry.name);
    if (!from) {
      e.preventDefault();
      return;
    }
    const payload: DraggedFile = { paneId: node.id, from, name: entry.name };
    e.dataTransfer.setData(FILE_MIME, JSON.stringify(payload));
    e.dataTransfer.effectAllowed = 'copy';
    e.stopPropagation();
  };

  const sendTo = (pane: MountedFilesPane) => {
    setSendOpen(false);
    if (!selectedEntry) return;
    const from = endFor(selectedEntry.name);
    const target = targetFor(pane);
    if (from && target) void copyTo(from, selectedEntry.name, target, pane.sideKey);
  };

  const fileSelected = !!selectedEntry && !isDirLike(selectedEntry);
  // Files and folders both travel: a folder is copied with what it holds.
  const canSend =
    !!selectedEntry && (selectedEntry.kind === 'file' || selectedEntry.kind === 'dir');
  // A machine once its session is open; this computer always (its pane exists on the desktop only).
  const canWrite = side.kind === 'local' || !!sftpId;
  // The system's file chooser, only where there is no local pane to drag from: in a
  // browser. On the desktop "This computer" sits beside the machine, and everything stays
  // inside Rite's panes rather than opening a window of its own.
  const canUpload = side.kind === 'remote' && !!sftpId && !isNativeShell();

  return (
    <div
      className="flex h-full w-full flex-col bg-card text-sm"
      ref={root}
      data-testid="files-pane"
      data-side={side.kind}
      style={{ pointerEvents: chrome.isDragging ? 'none' : undefined }}
    >
      {/* Header: what this pane shows, where it is, and what can be done here. */}
      <div className="flex items-center gap-1 border-b border-border px-2 py-1">
        <div
          draggable
          onDragStart={chrome.onDragStart}
          onDragEnd={chrome.onDragEnd}
          className="flex cursor-grab items-center gap-1.5 pr-1 font-medium"
          title={title}
        >
          <svg
            className="h-4 w-4 text-muted-foreground"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          >
            {side.kind === 'local' ? (
              <path d="M4 5h16v11H4zM2 19h20" strokeLinecap="round" strokeLinejoin="round" />
            ) : (
              <path
                d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z"
                strokeLinejoin="round"
              />
            )}
          </svg>
          <span className="max-w-[12rem] truncate" data-testid="files-title">
            {title}
          </span>
        </div>
        <nav
          className="flex min-w-0 flex-1 items-center overflow-x-auto text-muted-foreground"
          data-testid="files-path"
        >
          {listing &&
            crumbs(listing.path).map((c, i) => (
              <span key={c.path} className="flex items-center">
                {i > 1 && <span className="px-0.5">/</span>}
                <button
                  type="button"
                  className="rounded px-1 hover:bg-muted hover:text-foreground"
                  onClick={() => void load(c.path)}
                  data-drop-dir={c.path}
                  onDragOver={(e) => onDragOver(e, c.path)}
                  onDrop={(e) => onDrop(e, c.path)}
                >
                  {c.label}
                </button>
              </span>
            ))}
        </nav>
        <ToolButton
          label={t('files.up')}
          onClick={() => listing && void load(parentPath(listing.path))}
        >
          <path d="M12 19V5M5 12l7-7 7 7" />
        </ToolButton>
        <ToolButton label={t('files.refresh')} onClick={() => void load(dir)}>
          <path d="M4 4v6h6M20 20v-6h-6M5 15a7 7 0 0012 2M19 9A7 7 0 007 7" />
        </ToolButton>
        <ToolButton
          label={showHidden ? t('files.hideHidden') : t('files.showHidden')}
          active={showHidden}
          onClick={() => setShowHidden((v) => !v)}
        >
          <path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z" />
          <circle cx="12" cy="12" r="3" />
        </ToolButton>
        {canWrite && (
          <>
            <ToolButton
              label={t('files.newFolder')}
              onClick={() => setNaming({ mode: 'mkdir', value: '' })}
            >
              <path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2zM12 11v6M9 14h6" />
            </ToolButton>
          </>
        )}
        {canUpload && (
          <>
            <ToolButton
              label={t('files.uploadFromComputer')}
              onClick={() => fileInput.current?.click()}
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
        <ToolButton label={t('files.close')} onClick={chrome.onClose}>
          <path d="M6 6l12 12M18 6L6 18" />
        </ToolButton>
      </div>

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
            {naming.mode === 'mkdir' ? t('files.newFolderAsk') : t('files.renameAsk')}
          </label>
          <input
            id={`files-name-${node.id}`}
            data-testid="files-name-input"
            autoFocus
            value={naming.value}
            onChange={(e) => setNaming({ ...naming, value: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setNaming(null);
            }}
            className="min-w-0 flex-1 rounded border border-border bg-background px-2 py-0.5"
          />
        </form>
      )}

      {/* Actions on the selected entry. */}
      {/* A fixed slot, so selecting a row never moves the list under the pointer — a
          bar that appeared on selection pushed the rows down between the two clicks of a
          double-click, and the second one landed on another row. */}
      <div className="h-8 flex-none border-b border-border bg-muted/40">
        {selectedEntry ? (
          <div className="flex h-full items-center gap-1 px-2" data-testid="files-actions">
            <span className="mr-1 truncate text-muted-foreground">{selectedEntry.name}</span>
            {canSend && others.length > 0 && (
              <div className="relative">
                <button
                  type="button"
                  className="rounded px-2 py-0.5 hover:bg-muted"
                  onClick={() => setSendOpen((v) => !v)}
                  data-testid="files-send-to"
                >
                  {t('files.sendTo')}
                </button>
                {sendOpen && (
                  <div className="absolute left-0 top-full z-20 mt-1 min-w-[14rem] rounded-md border border-border bg-popover py-1 shadow-lg">
                    {others.map((p) => (
                      <button
                        key={p.paneId}
                        type="button"
                        className="block w-full truncate px-3 py-1 text-left hover:bg-muted"
                        onClick={() => sendTo(p)}
                      >
                        {p.title} <span className="text-muted-foreground">— {p.dir}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
            {fileSelected && side.kind === 'remote' && !isNativeShell() && sftpId && (
              <button
                type="button"
                className="rounded px-2 py-0.5 hover:bg-muted"
                onClick={() =>
                  void SftpApi.download(sftpId, joinPath(dir, selectedEntry.name)).catch((e) =>
                    setStatus({ kind: 'error', label: message(e) }),
                  )
                }
              >
                {t('files.download')}
              </button>
            )}
            {canWrite && (
              <>
                <button
                  type="button"
                  className="rounded px-2 py-0.5 hover:bg-muted"
                  onClick={() =>
                    selectedEntry && setNaming({ mode: 'rename', value: selectedEntry.name })
                  }
                >
                  {t('files.rename')}
                </button>
                <button
                  type="button"
                  className="rounded px-2 py-0.5 text-destructive hover:bg-muted"
                  onClick={() => void remove()}
                >
                  {t('files.delete')}
                </button>
              </>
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
        className={`relative min-h-0 flex-1 overflow-auto ${dropDir === dir ? 'ring-2 ring-inset ring-primary' : ''}`}
        onDragOver={(e) => onDragOver(e)}
        onDragLeave={() => setDropDir(null)}
        onDrop={(e) => onDrop(e)}
        onClick={() => setSelected(null)}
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
            <thead className="sticky top-0 bg-card text-xs text-muted-foreground">
              <tr>
                <th className="px-2 py-1 text-left font-normal">{t('files.name')}</th>
                <th className="w-20 px-2 py-1 text-right font-normal">{t('files.size')}</th>
                <th className="w-36 px-2 py-1 text-right font-normal">{t('files.modified')}</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((entry) => {
                const path = joinPath(dir, entry.name);
                const isDir = isDirLike(entry);
                return (
                  <tr
                    key={entry.name}
                    data-testid="files-row"
                    data-name={entry.name}
                    draggable
                    onDragStart={(e) => onRowDragStart(e, entry)}
                    data-drop-dir={isDir ? path : undefined}
                    onDragOver={isDir ? (e) => onDragOver(e, path) : undefined}
                    onDrop={isDir ? (e) => onDrop(e, path) : undefined}
                    onClick={(e) => {
                      e.stopPropagation();
                      setSelected(entry.name);
                    }}
                    onDoubleClick={() => enter(entry)}
                    className={`cursor-default select-none ${selected === entry.name ? 'bg-primary/15' : 'hover:bg-muted/60'} ${
                      dropDir === path ? 'ring-2 ring-inset ring-primary' : ''
                    }`}
                  >
                    <td className="truncate px-2 py-0.5" title={entry.name}>
                      <span className="mr-1.5 inline-block w-4 text-center text-muted-foreground">
                        {isDir ? '▸' : entry.kind === 'symlink' ? '↪' : '·'}
                      </span>
                      {entry.name}
                    </td>
                    <td className="whitespace-nowrap px-2 py-0.5 text-right tabular-nums text-muted-foreground">
                      {isDir ? '' : humanSize(entry.size)}
                    </td>
                    <td className="whitespace-nowrap px-2 py-0.5 text-right tabular-nums text-muted-foreground">
                      {entry.modified ? shortDate(entry.modified) : ''}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {listing && entries.length === 0 && (
          <p className="p-4 text-muted-foreground">{t('files.empty')}</p>
        )}
        {dropDir && (
          <div className="pointer-events-none absolute bottom-2 left-1/2 -translate-x-1/2 rounded-md bg-primary px-3 py-1 text-xs text-primary-foreground shadow">
            {t('files.dropInto', { path: dropDir })}
          </div>
        )}
      </div>

      {/* A taken name: one question, in the pane, before anything is written. */}
      {conflict && (
        <div
          data-testid="files-conflict"
          className="flex flex-wrap items-center gap-2 border-t border-border bg-muted/40 px-2 py-1.5 text-xs"
        >
          <span className="min-w-0 flex-1 truncate">
            {t('files.conflictTitle', { name: conflict.name })}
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

      {/* The last transfer, or what went wrong. */}
      {status.kind !== 'idle' && (
        <div
          data-testid="files-status"
          data-status={status.kind}
          className={`border-t border-border px-2 py-1 text-xs ${status.kind === 'error' ? 'text-destructive' : 'text-muted-foreground'}`}
        >
          {status.kind === 'busy' ? t('files.transferring', { name: status.label }) : status.label}
        </div>
      )}
    </div>
  );
}

function ToolButton({
  label,
  onClick,
  active,
  children,
}: {
  label: string;
  onClick: () => void;
  active?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className={`rounded p-1 hover:bg-muted ${active ? 'text-primary' : 'text-muted-foreground hover:text-foreground'}`}
    >
      <svg
        className="h-4 w-4"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {children}
      </svg>
    </button>
  );
}
