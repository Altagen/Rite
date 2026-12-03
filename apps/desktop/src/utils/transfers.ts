/**
 * The transfers this window started, followed while they run (ADR 0034 §8).
 *
 * The server keeps the jobs; this keeps which pane each one lands in, polls while any is
 * running, and tells the panes showing the target to reload when one ends.
 */
import { SftpApi, type TransferView } from './sftpApi';
import { FilesPanes } from './filesSessions';

interface Landing {
  sideKey: string;
  dir: string;
}

const landing = new Map<string, Landing>();
/** For a move: the directory the original leaves, refreshed when it is gone. */
const leaving = new Map<string, Landing>();
let views: TransferView[] = [];
const dismissed = new Set<string>();
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | null = null;

const notify = () => listeners.forEach((l) => l());

async function poll() {
  timer = null;
  try {
    const all = await SftpApi.listTransfers();
    for (const v of all) {
      const before = views.find((x) => x.id === v.id);
      const where = landing.get(v.id);
      if (where && v.state !== 'running' && (!before || before.state === 'running')) {
        FilesPanes.changed(where.sideKey, where.dir);
        const from = leaving.get(v.id);
        if (from) FilesPanes.changed(from.sideKey, from.dir);
      }
    }
    views = all.filter((v) => landing.has(v.id) && !dismissed.has(v.id));
    notify();
  } catch {
    // The next poll tries again.
  }
  if (views.some((v) => v.state === 'running')) timer = setTimeout(() => void poll(), 600);
}

export const Transfers = {
  /** A transfer just started from this window, landing in `dir` on `sideKey`. */
  started(id: string, where: Landing, from?: Landing) {
    landing.set(id, where);
    if (from) leaving.set(id, from);
    if (!timer) timer = setTimeout(() => void poll(), 150);
  },
  all: () => views,
  cancel: (id: string) => SftpApi.cancelTransfer(id).then(() => poll()),
  /** Hide finished transfers from the panel. */
  clearFinished() {
    for (const v of views) if (v.state !== 'running') dismissed.add(v.id);
    views = views.filter((v) => v.state === 'running');
    notify();
  },
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};
