/**
 * The SFTP and local-file routes (ADR 0034), called directly.
 *
 * Not through the command transport the rest of `Backend` uses: an upload is a request
 * body streamed from a `File`, and a download is bytes rather than JSON, neither of which
 * that layer carries. Same token, same error shape.
 */
import { bearerToken } from './session';
import { RiteHttpError, kindFor, notifyUnauthorized } from './httpError';

export type EntryKind = 'dir' | 'file' | 'symlink' | 'other';

export interface FileEntry {
  name: string;
  kind: EntryKind;
  size: number;
  /** Seconds since the epoch. */
  modified: number | null;
  permissions: number | null;
  /** For a symlink: whether it can be entered like a directory. */
  targetIsDir: boolean;
}

export interface Listing {
  path: string;
  entries: FileEntry[];
}

/** One end of a copy: this computer, or an open SFTP session. */
export type CopyEnd =
  { side: 'local'; path: string } | { side: 'remote'; sftpId: string; path: string };

export type OnConflict = 'ask' | 'replace' | 'keepBoth' | 'skip';

export interface TransferView {
  id: string;
  name: string;
  state: 'running' | 'done' | 'failed' | 'cancelled';
  bytes: number;
  total: number;
  filesDone: number;
  filesTotal: number;
  path: string;
  /** A move: the original goes once the copy is complete. */
  moving: boolean;
  /** One `.tar.gz` stream: `bytes` counts it compressed, `total` is unknown (0). */
  archive: boolean;
  error: string | null;
}

export type CopyTarget =
  { side: 'local'; dir: string } | { side: 'remote'; sftpId: string; dir: string };

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const token = bearerToken();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  let res: Response;
  try {
    res = await fetch(path, { ...init, headers });
  } catch {
    throw new RiteHttpError(`can't reach the server (${path})`, 0, 'unreachable');
  }
  if (!res.ok) {
    let detail = res.statusText;
    try {
      detail = ((await res.json()) as { error?: string }).error ?? detail;
    } catch {
      // no JSON body
    }
    if (res.status === 401) notifyUnauthorized();
    throw new RiteHttpError(detail, res.status, kindFor(res.status));
  }
  return res;
}

const jsonBody = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

const q = (params: Record<string, string | boolean | undefined>) =>
  Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== false)
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join('&');

export const SftpApi = {
  async open(
    connectionId: string,
    sessionSecret?: string,
  ): Promise<{ sftpId: string; home: string }> {
    return (await call('/api/sftp/open', jsonBody({ connectionId, sessionSecret }))).json();
  },
  /**
   * Open on a target the client decrypted (shared instance, or the desktop in a remote
   * context): Quick SSH's request, answered with a files channel.
   */
  async openQuick(target: {
    host: string;
    port: number;
    username: string;
    authMethod: unknown;
    jumps?: unknown[];
    collectionId?: string;
    itemId?: string;
  }): Promise<{ sftpId: string; home: string }> {
    return (await call('/api/sftp/open-quick', jsonBody({ jumps: [], ...target }))).json();
  },
  async close(sftpId: string): Promise<void> {
    await call(`/api/sftp/${sftpId}`, { method: 'DELETE' }).catch(() => undefined);
  },
  async list(sftpId: string, path?: string): Promise<Listing> {
    return (await call(`/api/sftp/${sftpId}/list?${q({ path })}`)).json();
  },
  async mkdir(sftpId: string, dir: string, name: string): Promise<string> {
    return (
      (await (await call(`/api/sftp/${sftpId}/mkdir`, jsonBody({ dir, name }))).json()) as {
        path: string;
      }
    ).path;
  },
  async rename(sftpId: string, path: string, newName: string): Promise<string> {
    return (
      (await (await call(`/api/sftp/${sftpId}/rename`, jsonBody({ path, newName }))).json()) as {
        path: string;
      }
    ).path;
  },
  async remove(sftpId: string, path: string, recursive = false): Promise<void> {
    await call(`/api/sftp/${sftpId}/delete`, jsonBody({ path, recursive }));
  },
  /** Send a file picked or dropped in the page into `dir` on the machine. */
  async upload(
    sftpId: string,
    dir: string,
    file: File | Blob,
    name: string,
    overwrite = false,
  ): Promise<string> {
    const res = await call(`/api/sftp/${sftpId}/upload?${q({ dir, name, overwrite })}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream' },
      body: file,
    });
    return ((await res.json()) as { path: string }).path;
  },
  /**
   * Hand a remote file to the browser as a download, written straight to disk.
   *
   * A link cannot carry the token, so the page asks for a one-time ticket for this file
   * and lets the browser follow a plain link with it: the bytes go from the machine,
   * through the server in chunks, to the browser's own download — never held by the page,
   * whatever the file's size.
   */
  async download(sftpId: string, path: string): Promise<void> {
    const { ticket } = (await (
      await call(`/api/sftp/${sftpId}/download-ticket`, jsonBody({ path }))
    ).json()) as { ticket: string };
    const a = document.createElement('a');
    a.href = `/api/sftp/${sftpId}/fetch?${q({ ticket })}`;
    a.download = path.split('/').pop() || 'download';
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  },
  async localMkdir(dir: string, name: string): Promise<string> {
    return (
      (await (await call('/api/files/local/mkdir', jsonBody({ dir, name }))).json()) as {
        path: string;
      }
    ).path;
  },
  async localRename(path: string, newName: string): Promise<string> {
    return (
      (await (await call('/api/files/local/rename', jsonBody({ path, newName }))).json()) as {
        path: string;
      }
    ).path;
  },
  async localRemove(path: string, recursive = false): Promise<void> {
    await call('/api/files/local/delete', jsonBody({ path, recursive }));
  },
  async chmod(sftpId: string, path: string, mode: number): Promise<void> {
    await call(`/api/sftp/${sftpId}/chmod`, jsonBody({ path, mode }));
  },
  async touch(sftpId: string, dir: string, name: string): Promise<string> {
    return (
      (await (await call(`/api/sftp/${sftpId}/touch`, jsonBody({ dir, name }))).json()) as {
        path: string;
      }
    ).path;
  },
  async localChmod(path: string, mode: number): Promise<void> {
    await call('/api/files/local/chmod', jsonBody({ path, mode }));
  },
  async localTouch(dir: string, name: string): Promise<string> {
    return (
      (await (await call('/api/files/local/touch', jsonBody({ dir, name }))).json()) as {
        path: string;
      }
    ).path;
  },
  async localList(path?: string): Promise<Listing> {
    return (await call(`/api/files/local/list?${q({ path })}`)).json();
  },
  /**
   * Start a copy of a file or a folder between two sides, in the background. A taken name
   * is a 409 (`RiteHttpError`) unless `onConflict` says what to do.
   */
  async startTransfer(
    from: CopyEnd,
    to: CopyTarget,
    onConflict: OnConflict = 'ask',
    mode: 'copy' | 'move' = 'copy',
  ): Promise<{ id?: string; skipped?: boolean; moved?: boolean; path?: string }> {
    return (await call('/api/transfers', jsonBody({ from, to, onConflict, mode }))).json();
  },
  async listTransfers(): Promise<TransferView[]> {
    return (await call('/api/transfers')).json();
  },
  async cancelTransfer(id: string): Promise<void> {
    await call(`/api/transfers/${id}`, { method: 'DELETE' }).catch(() => undefined);
  },
};

/** The parent of a path, `/` at the top. */
export function parentPath(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  const i = trimmed.lastIndexOf('/');
  return i <= 0 ? '/' : trimmed.slice(0, i);
}

/** `dir/name` without doubling the slash at the root. */
export function joinPath(dir: string, name: string): string {
  return dir.endsWith('/') ? `${dir}${name}` : `${dir}/${name}`;
}

/** The segments of an absolute path, each with the path up to it, for a breadcrumb. */
export function crumbs(path: string): { label: string; path: string }[] {
  const parts = path.split('/').filter(Boolean);
  const out = [{ label: '/', path: '/' }];
  parts.forEach((p, i) => out.push({ label: p, path: '/' + parts.slice(0, i + 1).join('/') }));
  return out;
}

/** `0o755` → `rwxr-xr-x`. */
export function modeString(mode: number): string {
  let out = '';
  for (let shift = 6; shift >= 0; shift -= 3) {
    const b = (mode >> shift) & 7;
    out += (b & 4 ? 'r' : '-') + (b & 2 ? 'w' : '-') + (b & 1 ? 'x' : '-');
  }
  return out;
}

/** A size as people read it. */
export function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = bytes / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[u]}`;
}
