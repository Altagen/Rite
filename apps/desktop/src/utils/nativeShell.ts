/**
 * Native multi-window shell bridge (ADR 0014 phase 4).
 *
 * The desktop shell (wry) runs one window per context, each with its own loopback
 * server. It injects the launch token + the window's target context, and exposes
 * an IPC channel so the frontend can ask it to open (or focus) another context in
 * its own window — instead of the old reload-based context flip. In the browser
 * (web build) none of this is present, so every helper degrades to a no-op.
 */

import { Backend } from './backend';

/** True when running inside the native desktop shell (a launch token is present). */
export function isNativeShell(): boolean {
  return typeof window !== 'undefined' && !!window.__RITE_TOKEN__;
}

/** The context this native window was opened for, if any. */
export function nativeContext(): RiteNativeContext | undefined {
  return typeof window !== 'undefined' ? window.__RITE_CONTEXT__ : undefined;
}

/** A context the hub can ask the shell to open in its own window. */
export type OpenContextRequest =
  // path ⇒ a specific vault (multi-vault, ADR 0014); pendingLabel ⇒ a brand-new vault not yet
  // registered — the frontend registers it once its master password is set (Part 3).
  | { kind: 'local'; path?: string; pendingLabel?: string }
  | { kind: 'server'; id: string; url: string; label?: string };

/** A local vault the shell knows about (from `window.__RITE_VAULTS__`). */
export interface NativeVault {
  path: string;
  label: string;
  /** Device-local icon: an emoji or a `data:` image URI (ADR 0014). Absent ⇒ default glyph. */
  icon?: string;
}

/**
 * The local vaults the shell injected for this window (ADR 0014 multi-vault). The shell
 * seeds the default vault, so this is non-empty natively; empty in the web build.
 */
export function nativeVaults(): NativeVault[] {
  if (typeof window === 'undefined') return [];
  const v = window.__RITE_VAULTS__;
  return Array.isArray(v) ? v : [];
}

/** A vault-management command the hub asks the shell to run (ADR 0014). */
export type VaultCommand =
  | { type: 'vault-new'; path?: string; label?: string } // path ⇒ create there; absent ⇒ save dialog
  | { type: 'vault-open-file' } // shell shows an open dialog
  | { type: 'vault-rename'; path: string; label: string }
  | { type: 'vault-forget'; path: string } // drop from the roster (keeps the file)
  | { type: 'vault-delete'; path: string } // drop from the roster AND delete the file (irreversible)
  | { type: 'vault-ready'; path: string; label: string } // register a new vault once its password is set
  | { type: 'vault-set-icon'; path: string; icon?: string } // emoji, or absent to clear
  | { type: 'vault-set-image'; path: string }; // shell picks a device-local image

/**
 * Ask the native shell to run a vault-management command. Returns false when there's no shell
 * (web build). The shell pushes the updated roster back via a `rite-vaults-changed` event.
 */
export function sendVaultCommand(cmd: VaultCommand): boolean {
  if (typeof window === 'undefined' || !window.ipc) return false;
  window.ipc.postMessage(JSON.stringify(cmd));
  return true;
}

/**
 * Subscribe to shell-pushed roster changes (the shell fires `rite-vaults-changed` after a vault
 * command). Returns an unsubscribe fn. No-op in the web build.
 */
export function onVaultsChanged(handler: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener('rite-vaults-changed', handler);
  return () => window.removeEventListener('rite-vaults-changed', handler);
}

/**
 * Ask the native shell to enter/leave real OS fullscreen (focus mode, ADR n/a — client ergonomics).
 * The shell runs `tao` `Window::set_fullscreen`. No-op in the web build (there's no shell), where
 * focus mode isn't offered anyway (gated on isNativeShell()).
 */
export function setNativeFullscreen(on: boolean): void {
  if (typeof window === 'undefined' || !window.ipc) return;
  window.ipc.postMessage(JSON.stringify({ type: 'set-fullscreen', on }));
}

/**
 * Ask the shell for a native file chooser and resolve with the path chosen, or `null` when
 * it was cancelled — the shell answers either way, so this never hangs.
 *
 * This is the only way a page can name a file on disk: a browser file input hands over the
 * contents and never the path, which is what a key named on disk needs (ADR 0028 §1). In the
 * web build there is no shell to ask, so it resolves `null` and the caller keeps its field.
 */
export function pickNativeFile(title?: string): Promise<string | null> {
  if (typeof window === 'undefined' || !window.ipc) return Promise.resolve(null);
  const ipc = window.ipc;
  const token = `pick-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return new Promise((resolve) => {
    const onPicked = (e: Event) => {
      const detail = (e as CustomEvent<{ token?: string; path?: string | null }>).detail;
      // More than one chooser can be in flight (two forms open): answer only this one.
      if (!detail || detail.token !== token) return;
      window.removeEventListener('rite-file-picked', onPicked);
      resolve(detail.path ?? null);
    };
    window.addEventListener('rite-file-picked', onPicked);
    ipc.postMessage(JSON.stringify({ type: 'pick-file', token, ...(title ? { title } : {}) }));
  });
}

/**
 * Save a file the page made (an export), resolving with where it went, or `null` when it
 * was cancelled or could not be written.
 *
 * The desktop window does not handle a browser download, so the shell raises a "save as"
 * chooser and writes the file itself. In a browser this is a download, which says nothing
 * back: it resolves `name`.
 */
export function saveTextFile(name: string, content: string): Promise<string | null> {
  if (typeof window === 'undefined') return Promise.resolve(null);
  const ipc = window.ipc;
  if (!ipc) {
    const url = URL.createObjectURL(new Blob([content], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return Promise.resolve(name);
  }
  const token = `save-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return new Promise((resolve) => {
    const onSaved = (e: Event) => {
      const detail = (e as CustomEvent<{ token?: string; path?: string | null }>).detail;
      if (!detail || detail.token !== token) return;
      window.removeEventListener('rite-file-saved', onSaved);
      resolve(detail.path ?? null);
    };
    window.addEventListener('rite-file-saved', onSaved);
    ipc.postMessage(JSON.stringify({ type: 'save-file', token, name, content }));
  });
}

/** The default path a new vault would be written to (shell-injected), for the create dialog. */
export function suggestedVaultPath(): string | undefined {
  return typeof window !== 'undefined' ? window.__RITE_SUGGESTED_VAULT_PATH__ : undefined;
}

/**
 * A vault path as the mock writes it: `~/work/acme-vault.db` rather than the whole
 * absolute path, which in a 320px menu row is ellipsised down to nothing useful.
 *
 * The home directory is derived from the path the shell already injects for the
 * create dialog — no new plumbing, and no guess: if it doesn't look like a home
 * path the path is left exactly as it is.
 */
export function shortenVaultPath(path: string): string {
  const suggested = suggestedVaultPath();
  const home =
    suggested?.match(/^(\/.+?)\/\.local\/share\/rite\//)?.[1] ??
    suggested?.match(/^(\/(?:home|Users)\/[^/]+)\//)?.[1];
  return home && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/**
 * Open the create-vault dialog. Decoupled via a DOM event so any surface (header, pill, hub,
 * picker) can trigger the single dialog mounted in the workspace, without prop-drilling.
 */
export function openCreateVault(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('rite-create-vault'));
}

/** Subscribe to create-vault requests; returns an unsubscribe fn. */
export function onCreateVault(handler: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener('rite-create-vault', handler);
  return () => window.removeEventListener('rite-create-vault', handler);
}

/**
 * Ask the native shell to open the given context in a window (or focus it if it's
 * already open — the shell's one-window-per-context registry decides). Returns
 * false when there is no shell to ask (web build), so callers can fall back.
 */
export function requestOpenContext(request: OpenContextRequest): boolean {
  if (typeof window === 'undefined' || !window.ipc) return false;
  window.ipc.postMessage(JSON.stringify({ type: 'open-context', ...request }));
  return true;
}

/**
 * Ask the native shell to switch THIS window to the given context IN PLACE (ADR 0014,
 * "one window = one vault"): the current vault locks and the window reloads onto the new
 * one — no second window. If the target is already open in another window, the shell
 * focuses that instead (one-window-per-context). This is the default when picking a
 * vault/server; {@link requestOpenContext} is the explicit "open in new window". Returns
 * false in the web build.
 */
export function requestSwitchContext(request: OpenContextRequest): boolean {
  if (typeof window === 'undefined' || !window.ipc) return false;
  window.ipc.postMessage(JSON.stringify({ type: 'switch-context', ...request }));
  return true;
}

/**
 * Ask the shell to rebuild THIS window onto its current context (fresh server + webview). Use
 * this after a vault reset instead of `window.location.reload()`, because a plain reload re-injects
 * the roster snapshot frozen at window-creation time — the rebuild regenerates it. No-op in web.
 */
export function requestReloadContext(): boolean {
  if (typeof window === 'undefined' || !window.ipc) return false;
  window.ipc.postMessage(JSON.stringify({ type: 'reload-context' }));
  return true;
}

/**
 * On a server-context window, activate the injected server so this window's local
 * server proxies to it, then reload once into the remote's login. Guarded by the
 * current active context so the post-activation reload does not re-trigger. A
 * local window (or the web build) is a no-op.
 */
export async function applyNativeContext(): Promise<void> {
  const ctx = nativeContext();
  if (!ctx || ctx.kind !== 'server' || !ctx.id) return;
  try {
    const current = await Backend.Context.get();
    // Already proxying to this server (post-reload) → nothing to do.
    if (current.active !== 'local' && current.active.id === ctx.id) return;
    await Backend.Context.setActive(ctx.id);
    window.location.reload();
  } catch {
    // No context control plane here — leave the window on its default view.
  }
}
