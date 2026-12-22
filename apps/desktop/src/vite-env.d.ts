/// <reference types="vite/client" />

/** This client's release, from package.json at build time (ADR 0008 version check). */
declare const __RITE_VERSION__: string;

/** The context a native window was opened for (ADR 0014 phase 4). `hub` is the
 * launch window: it shows the context picker before any context is chosen. */
interface RiteNativeContext {
  kind: 'local' | 'server' | 'hub';
  id?: string | null;
  url?: string | null;
  label?: string | null;
  /** For a local window (multi-vault, ADR 0014): the vault `.db` this window opened. */
  path?: string | null;
  /** A brand-new vault's chosen name, set only until its master password is created — the
   * frontend registers it in the roster once setup succeeds (ADR 0014, register-after-password). */
  pendingLabel?: string | null;
  /** True when this window's vault is Rite's default base vault — abandoning it recreates a fresh
   * one in place rather than switching away. */
  isDefault?: boolean;
}

/** A local vault the shell knows about (multi-vault roster, ADR 0014). */
interface RiteNativeVault {
  path: string;
  label: string;
  icon?: string;
}

/** Compatible rendering as the Linux desktop shell started (`utils/rendering`). */
interface RiteRendering {
  /** The DMA-BUF renderer is off for this run. */
  active: boolean;
  /** The environment set WEBKIT_DISABLE_DMABUF_RENDERER, so the setting is not read. */
  fromEnv: boolean;
}

interface Window {
  /**
   * Bearer token injected by the desktop shell (wry) so the frontend can
   * authenticate to the loopback rite-server. Absent in browser/dev mode.
   */
  __RITE_TOKEN__?: string;
  /**
   * Which context this native window should show (injected by the shell). The
   * local window gets `{kind:'local'}`; a server window carries the roster entry.
   */
  __RITE_CONTEXT__?: RiteNativeContext;
  /** wry IPC bridge: the frontend asks the shell to open a context in a window. */
  ipc?: { postMessage: (message: string) => void };
  /** Local vaults the shell knows about (multi-vault roster, ADR 0014). */
  __RITE_VAULTS__?: RiteNativeVault[];
  /** Where a new vault would be written by default (shown in the create dialog, ADR 0014). */
  __RITE_SUGGESTED_VAULT_PATH__?: string;
  /**
   * This machine's UI preferences, as the shell holds them in `device.json`. Present only
   * in the desktop shell, where `localStorage` cannot be used: the server binds a random
   * port, so the window's origin — and everything keyed by it — is new on every launch.
   * Read and written through `utils/deviceStore`, never directly.
   */
  __RITE_DEVICE__?: Record<string, unknown>;
  /** Present only in the Linux desktop shell, where compatible rendering is offered. */
  __RITE_RENDERING__?: RiteRendering;
}

declare module '*.png' {
  const value: string;
  export default value;
}

declare module '*.jpg' {
  const value: string;
  export default value;
}

declare module '*.jpeg' {
  const value: string;
  export default value;
}

declare module '*.svg' {
  const value: string;
  export default value;
}
