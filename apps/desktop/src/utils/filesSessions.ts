/**
 * The SFTP session each files pane holds, by pane id.
 *
 * Outside the pane tree because a session is a live handle, not part of what a tab or a
 * layout describes — the same reason a terminal's PTY is not in the tree either. The pane
 * opens it, its kind's `dispose` closes it.
 */
import { SftpApi } from './sftpApi';

const sessions = new Map<string, string>();
/**
 * How the active connection source opens a machine's files (`ConnectionsSource.openFiles`),
 * set by the workspace: the pane knows a connection id, the source knows how to open it
 * in this context — asking for a secret, or decrypting a shared record.
 */
let opener: ((connectionId: string) => Promise<string>) | null = null;
/** Opens in flight, so a pane mounted twice — a re-render, a moved tab — opens once. */
const opening = new Map<string, Promise<string>>();

export const FilesSessions = {
  setOpener(fn: ((connectionId: string) => Promise<string>) | null) {
    opener = fn;
  },
  /** Open through the active source, or by id against this server when none is set. */
  openMachine(connectionId: string): Promise<string> {
    return opener ? opener(connectionId) : SftpApi.open(connectionId).then((o) => o.sftpId);
  },
  get: (paneId: string) => sessions.get(paneId),
  /** The pane's session: the one it has, the one being opened, or a new one. */
  open(paneId: string, start: () => Promise<string>): Promise<string> {
    const have = sessions.get(paneId);
    if (have) return Promise.resolve(have);
    let pending = opening.get(paneId);
    if (!pending) {
      pending = start()
        .then((id) => {
          sessions.set(paneId, id);
          return id;
        })
        .finally(() => opening.delete(paneId));
      opening.set(paneId, pending);
    }
    return pending;
  },
  set: (paneId: string, sftpId: string) => {
    sessions.set(paneId, sftpId);
  },
  async close(paneId: string) {
    const id = sessions.get(paneId);
    sessions.delete(paneId);
    if (id) await SftpApi.close(id);
  },
};

/** A files pane as other panes see it: where it is, so a copy can be aimed at it. */
export interface MountedFilesPane {
  paneId: string;
  title: string;
  /** `local`, or `remote:<connectionId>`: two panes with the same key show the same disk. */
  sideKey: string;
  sftpId?: string;
  dir: string;
}

const mounted = new Map<string, MountedFilesPane>();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

/** The files panes on screen, so "Send to" can list them and a copy can refresh them. */
export const FilesPanes = {
  update(pane: MountedFilesPane) {
    mounted.set(pane.paneId, pane);
    notify();
  },
  remove(paneId: string) {
    mounted.delete(paneId);
    notify();
  },
  all: () => [...mounted.values()],
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  /** Something changed in `dir` on `sideKey`: panes showing it reload. */
  changed(sideKey: string, dir: string) {
    window.dispatchEvent(new CustomEvent('rite-files-changed', { detail: { sideKey, dir } }));
  },
};
