/**
 * Connections Store
 *
 * Manages SSH/SFTP connections:
 * - Loading connections from backend
 * - Creating, updating, deleting connections
 * - Storing connections in local state
 */

import { create } from 'zustand';
import type { VocabEntry } from './labelsFormat';
import { Backend } from '../utils/backend';
import { errorHandler, ErrorSeverity, ErrorCategory } from '../utils/errorHandler';

export type Protocol = 'SSH' | 'SFTP' | 'Local';
export type AuthType = 'password' | 'publicKey' | 'agent';

/**
 * Auth method as sent to the backend (mirrors the Rust `AuthMethod` enum).
 * `agent` authenticates via the local SSH agent (SSH_AUTH_SOCK) — the private
 * key never leaves the agent; `identity` optionally pins one key by SHA256
 * fingerprint (else all are offered), `forward` requests agent forwarding.
 */
export type AuthMethodInput =
  // `password` absent ⇒ nothing kept: asked at connect and used for that session only
  // (ADR 0024 §4), the same contract `passphrase` has below.
  | { type: 'password'; password?: string }
  | { type: 'publicKey'; keyPath: string; passphrase?: string }
  // ADR 0024: the key itself, carried in the (encrypted) record. `keyPath` names a file on
  // whichever machine opens SSH — the person's own on a desktop, the container on a server,
  // where a browser cannot put one. `passphrase` absent ⇒ asked at connect and never stored.
  | { type: 'vaultKey'; key: string; passphrase?: string }
  | { type: 'agent'; identity?: string; forward?: boolean };

/** A saved port-forward config on a connection (started/stopped at runtime). */
export interface PortForwardConfig {
  forwardType?: string; // "local" (MVP); "remote"/"dynamic" reserved
  bindHost?: string | null; // local bind host; null ⇒ 127.0.0.1
  localPort: number;
  remoteHost: string;
  remotePort: number;
}

export interface ConnectionInfo {
  id: string;
  name: string;
  protocol: string;
  hostname: string;
  port: number;
  username: string;
  authType: string;
  /**
   * The key file this machine names, when it names one (ADR 0024 §6). A path is not a
   * secret: withholding it meant you could not see which key a machine used, and the form
   * reopened on "Password" — so typing one there converted the machine silently.
   */
  keyPath?: string | null;
  /**
   * Which key this machine carries, when it carries one (ADR 0028 §6). Derived from the
   * key's public half, which an OpenSSH file holds in the clear — so it is not a secret,
   * and it is the string `ssh-keygen -lf` prints, comparable against `authorized_keys`.
   * Null where the format does not publish one, absent where the key is a path.
   */
  keyFingerprint?: string | null;
  keyAlgorithm?: string | null;
  /**
   * A key passphrase is kept with this machine (ADR 0024 §4). Not a secret: it is the
   * difference between "this key has no passphrase" and "it has one and Rite holds it".
   * Without it the form's "remember this passphrase" box could only render unticked, on a
   * machine whose passphrase is in fact stored — a checkbox that lies about its own state.
   */
  hasStoredPassphrase?: boolean;
  /**
   * An SSH password is kept with this machine (ADR 0024 §4). Its sibling above, and not a
   * secret for the same reason: without it the form's "remember this password" box could
   * only render unticked on a machine whose password is in fact stored.
   */
  hasStoredPassword?: boolean;
  /**
   * What this machine does NOT keep, so whoever opens it knows to ask (ADR 0024 §4).
   * `needsPassphrase` cannot be derived — a key with no passphrase and a key whose
   * passphrase was not kept both hold none — so the record carries it.
   */
  needsPassphrase?: boolean;
  needsPassword?: boolean;
  color?: string | null;
  icon?: string | null;
  folder?: string | null;
  notes?: string | null;
  sshKeepAliveOverride?: string | null;
  sshKeepAliveInterval?: number | null;
  // Pre-connect hook: a local command run (in a PTY) before the SSH session opens,
  // e.g. `wg-quick up wg0` or `aws sso login`. Empty/absent ⇒ none.
  preconnect?: string | null;
  // Jump host (ProxyJump): the id of another connection to reach this one through
  // (a bastion). Chainable — the jump may itself have a jump. Empty/absent ⇒ direct.
  jump?: string | null;
  // Saved port forwards (started/stopped at runtime from the forwarding panel).
  forwards?: PortForwardConfig[];
  // Health-check opt-out (ADR 0017): false ⇒ this machine is never actively probed,
  // even where the server policy allows it. Absent/true ⇒ follow the policy. A machine
  // can opt out of probing but can't opt into more than the server permits.
  hc?: boolean | null;
  /**
   * The labels this machine carries.
   *
   * Sealed with the rest of the record, whatever the vocabulary's scope: a word may be
   * shared by the whole instance while WHICH machine wears it is readable only by this
   * collection's members (`components/Labels.tsx` holds the three scopes).
   */
  labels?: string[];
  createdAt: number;
  updatedAt: number;
  lastUsedAt?: number | null;
  // Collection provenance (ADR 0016): set when this machine lives in a shared
  // collection, so the sidebar can render it under a first-class collection node
  // (its own icon, colour and role) rather than a plain personal folder. Absent
  // for personal-vault and team connections.
  collectionId?: string | null;
  collectionName?: string | null;
  collectionColor?: string | null;
  collectionRole?: string | null; // 'owner' | 'editor' | 'viewer'
}

export interface CreateConnectionInput {
  name: string;
  protocol: Protocol;
  hostname: string;
  port: number;
  username: string;
  authMethod: AuthMethodInput;
  color?: string;
  icon?: string;
  folder?: string;
  notes?: string;
  sshKeepAliveOverride?: string | null;
  sshKeepAliveInterval?: number | null;
  preconnect?: string | null; // pre-connect hook (see ConnectionInfo.preconnect)
  jump?: string | null; // jump-host connection id (see ConnectionInfo.jump)
  forwards?: PortForwardConfig[]; // saved port forwards (see ConnectionInfo.forwards)
  hc?: boolean | null; // health-check opt-out (false ⇒ never probe; see ConnectionInfo.hc)
  labels?: string[]; // see ConnectionInfo.labels. A list replaces rather than merges.
  /**
   * This key's passphrase is not being stored, so connecting must ask for it (ADR 0024
   * §4). Not a secret — it records what the person said when they saved the machine, so a
   * key with no passphrase is never prompted for.
   */
  needsPassphrase?: boolean;
  /**
   * This machine's password is not being stored, so connecting must ask for it (ADR 0024
   * §4). The sibling of `needsPassphrase` directly above.
   */
  needsPassword?: boolean;
  // ADR 0016: save this machine into a shared collection (encrypted with the
  // collection key) instead of the personal vault. Absent ⇒ personal vault.
  collectionId?: string | null;
}

export interface UpdateConnectionInput {
  id: string;
  name?: string;
  protocol?: Protocol;
  hostname?: string;
  port?: number;
  username?: string;
  authMethod?: AuthMethodInput;
  color?: string | null; // null clears it (a machine with no colour)
  icon?: string;
  folder?: string;
  notes?: string;
  sshKeepAliveOverride?: string | null;
  sshKeepAliveInterval?: number | null;
  preconnect?: string | null; // pre-connect hook (see ConnectionInfo.preconnect)
  jump?: string | null; // jump-host connection id (see ConnectionInfo.jump)
  forwards?: PortForwardConfig[]; // saved port forwards (Some ⇒ replace the whole list)
  hc?: boolean | null; // health-check opt-out (false ⇒ never probe; see ConnectionInfo.hc)
  labels?: string[]; // see ConnectionInfo.labels. A list replaces rather than merges.
  needsPassphrase?: boolean; // see CreateConnectionInput
  needsPassword?: boolean; // see CreateConnectionInput
  /**
   * Drop the stored passphrase, keeping the key (ADR 0024 §4). Unticking "remember" needs
   * this: the client editing a machine does not hold its key, so it cannot send an
   * `authMethod` with the passphrase taken out.
   */
  forgetPassphrase?: boolean;
  /** Drop the stored password, keeping the machine (ADR 0024 §4). See `forgetPassphrase`. */
  forgetPassword?: boolean;
}

/**
 * The connection source the Workspace reads from (ADR 0014). Local/native shells
 * back it with this store (`/api/connections`); the accounts/web shell backs it
 * with browser-decrypted per-user + team connections. `connect` opens a terminal
 * session for a saved connection and returns its id.
 */
/** What a reveal hands back. Only the fields the stored method actually has. */
export interface RevealedSecret {
  password?: string;
  key?: string;
  keyPath?: string;
  passphrase?: string | null;
}

export interface ConnectionsSource {
  connections: ConnectionInfo[];
  selectedConnectionId: string | null;
  refresh: () => Promise<void>;
  select: (id: string | null) => void;
  remove: (id: string) => Promise<void>;
  /**
   * Open a session on a machine, and return its id.
   *
   * `command` is the program the CHANNEL runs, not something typed into a shell
   * afterwards (ADR 0022 §7.1) — a shell discards queued input while it sets the tty up,
   * so an agent's resume line has to be named here. Absent ⇒ the account's login shell.
   */
  connect: (conn: ConnectionInfo, command?: string) => Promise<string>;
  /**
   * Open an SFTP session on this machine (ADR 0034) and return its id — the files-pane
   * counterpart of `connect`, with the same secret handling: a local vault asks for what
   * the record does not keep, an instance's records are decrypted here and sent as Quick
   * SSH's are.
   */
  openFiles?: (conn: ConnectionInfo) => Promise<string>;
  create: (input: CreateConnectionInput) => Promise<void>;
  update: (input: UpdateConnectionInput) => Promise<void>;
  /**
   * Read one machine's stored secret back (ADR 0024 §5), on an explicit request and never
   * on render. Each context answers from where the plaintext already is: the browser holds
   * the record it decrypted to connect with, and a local vault asks rite-core — which is
   * also the only context where `allowSecretReveal` is a refusal rather than a convention.
   *
   * Throws when the policy says no, or when the caller's role may use the credential
   * without extracting it (a viewer, ADR 0016).
   */
  reveal?: (conn: ConnectionInfo) => Promise<RevealedSecret>;
  // ADR 0016: collections the caller may write into (owner/editor), for the
  // machine form's "save to collection" target. Undefined in the local vault
  // context (no collections there); populated by the accounts source.
  writableCollections?: { id: string; name: string }[];
  // Every readable collection (incl. empty ones + the synthetic "Personal"), so the
  // sidebar can show a collection node before it has any machine, plus its declared
  // sub-folders (so empty folders show). Accounts only.
  collections?: {
    id: string;
    name: string;
    color: string | null;
    role: string;
    folders: { name: string; color: string | null }[];
    memberCount: number;
    isPersonal: boolean;
    // Collection-wide active-probe opt-out (ADR 0017): false ⇒ never probe its machines.
    hc?: boolean | null;
    // The vocabulary this collection declares (see CollectionHeader.labels). Sealed in the
    // header, so it is this collection's members' and nobody else's — and it never travels
    // up to the instance.
    //
    // A word is a bare string when nobody chose a colour for it and an object when
    // somebody did — the two shapes a stored list holds, so a list written before colours
    // existed keeps working untouched.
    labels?: VocabEntry[];
    // Whether this collection has a Board (an itemsKey-encrypted blob of cards). The
    // blob itself is read via readBoard; this flag lets the UI show an indicator.
    hasBoard?: boolean;
  }[];
  // The collection Board (ADR 0016) — members-only cards, itemsKey-encrypted. Present
  // only in the accounts source (collections live there). readBoard decrypts the
  // stored blob; saveBoard re-encrypts and persists (editor+). Undefined in the local
  // vault context, where there are no shared collections.
  readBoard?: (collectionId: string) => Promise<import('../utils/board').BoardCard[]>;
  saveBoard?: (collectionId: string, cards: import('../utils/board').BoardCard[]) => Promise<void>;
  // Run a one-shot command on a machine and capture its output — agentless dashboard
  // detection (docker ps / systemctl). Routes to the right execute path per source
  // (vault by id, accounts by decrypted target).
  execRemote?: (
    connection: ConnectionInfo,
    command: string,
  ) => Promise<import('../utils/backend').RemoteCommandOutput>;
  // Agent discovery on a machine (ADR 0022 §4). Routes per source exactly as execRemote
  // does — and it is a SEPARATE member rather than a flag on that one because the two
  // reach different routes, which answer to different gates: an administrator may allow
  // container listings while refusing to let the product enumerate home directories.
  probeAgents?: (
    connection: ConnectionInfo,
    command: string,
  ) => Promise<import('../utils/backend').RemoteCommandOutput>;
  // Removing one conversation on a machine (ADR 0022 §6 addendum). Routes per source
  // like the two above, on the manage route — the same gate as discovery, and a name of
  // its own because what it runs is `rm` and not `ls`.
  manageAgents?: (
    connection: ConnectionInfo,
    command: string,
  ) => Promise<import('../utils/backend').RemoteCommandOutput>;
  // Start a local port forward on a machine. Routes per source like execRemote: the
  // vault path names the connection by id (the core decrypts it), the accounts path
  // sends the decrypted target and its jump chain, since the server can't read them.
  startForward?: (
    connection: ConnectionInfo,
    forward: PortForwardConfig,
  ) => Promise<import('../utils/backend').PortForwardInfo>;
  // True on a server context. Since ADR 0018 a local vault has collections too, so
  // "has collections" no longer means "is a server" — that one flag used to do both
  // jobs. This one gates what only a server can do: members, roles and sharing, and
  // the paste-only SSH import (a remote server has no access to your file paths).
  isServerContext?: boolean;
  // Collection + folder writes. A server context seals to members and a local
  // vault wraps with the master key, so the dialogs delegate instead of doing
  // crypto themselves — the same form serves both, and neither reaches for
  // session keys that may not exist.
  /** Returns the new collection's id, so the caller can place it in a folder. */
  createCollection?: (name: string, color: string | null, hc: boolean | null) => Promise<string>;
  renameCollection?: (
    id: string,
    name: string,
    color: string | null,
    hc: boolean | null,
    /** The declared vocabulary, in the two stored shapes. A list replaces; absent keeps. */
    labels?: VocabEntry[],
  ) => Promise<void>;
  /** Add or rename a folder inside a collection. `from` absent ⇒ create. */
  saveFolder?: (args: {
    collectionId: string;
    path: string;
    color: string | null;
    from?: string;
  }) => Promise<void>;
  /** Drop a folder; whatever was inside moves up to its parent, nothing is deleted. */
  deleteFolder?: (collectionId: string, path: string) => Promise<void>;
  deleteCollection?: (id: string) => Promise<void>;
}

interface ConnectionsState {
  // State
  connections: ConnectionInfo[];
  isLoading: boolean;
  error: string | null;
  selectedConnectionId: string | null;

  // Actions
  fetchConnections: () => Promise<void>;
  createConnection: (input: CreateConnectionInput) => Promise<ConnectionInfo>;
  updateConnection: (input: UpdateConnectionInput) => Promise<ConnectionInfo>;
  deleteConnection: (id: string) => Promise<void>;
  selectConnection: (id: string | null) => void;
  clearError: () => void;
}

export const useConnectionsStore = create<ConnectionsState>((set) => ({
  // Initial state
  connections: [],
  isLoading: false,
  error: null,
  selectedConnectionId: null,

  // Fetch all connections
  fetchConnections: async () => {
    try {
      set({ isLoading: true, error: null });
      const connections = await Backend.Connections.getAllConnections();
      set({ connections, isLoading: false });
    } catch (error) {
      errorHandler.handle('Failed to fetch connections', {
        severity: ErrorSeverity.ERROR,
        category: ErrorCategory.DATABASE,
        originalError: error,
        context: { store: 'connectionsStore', action: 'fetchConnections' },
      });
      set({
        error: `Failed to load connections: ${error}`,
        isLoading: false,
      });
    }
  },

  // Create a new connection
  createConnection: async (input: CreateConnectionInput) => {
    try {
      set({ isLoading: true, error: null });
      const connection = await Backend.Connections.createConnection(input);

      // Add to local state
      set((state) => ({
        connections: [...state.connections, connection],
        isLoading: false,
      }));

      return connection;
    } catch (error) {
      errorHandler.handle('Failed to create connection', {
        severity: ErrorSeverity.ERROR,
        category: ErrorCategory.DATABASE,
        originalError: error,
        context: {
          store: 'connectionsStore',
          action: 'createConnection',
          connectionName: input.name,
        },
      });
      set({
        error: `Failed to create connection: ${error}`,
        isLoading: false,
      });
      throw error;
    }
  },

  // Update an existing connection
  updateConnection: async (input: UpdateConnectionInput) => {
    try {
      set({ isLoading: true, error: null });
      const updatedConnection = await Backend.Connections.updateConnection(input);

      // Update in local state
      set((state) => ({
        connections: state.connections.map((conn) =>
          conn.id === updatedConnection.id ? updatedConnection : conn,
        ),
        isLoading: false,
      }));

      return updatedConnection;
    } catch (error) {
      errorHandler.handle('Failed to update connection', {
        severity: ErrorSeverity.ERROR,
        category: ErrorCategory.DATABASE,
        originalError: error,
        context: { store: 'connectionsStore', action: 'updateConnection', connectionId: input.id },
      });
      set({
        error: `Failed to update connection: ${error}`,
        isLoading: false,
      });
      throw error;
    }
  },

  // Delete a connection
  deleteConnection: async (id: string) => {
    try {
      set({ isLoading: true, error: null });
      await Backend.Connections.deleteConnection(id);

      // Remove from local state
      set((state) => ({
        connections: state.connections.filter((conn) => conn.id !== id),
        selectedConnectionId: state.selectedConnectionId === id ? null : state.selectedConnectionId,
        isLoading: false,
      }));
    } catch (error) {
      errorHandler.handle('Failed to delete connection', {
        severity: ErrorSeverity.ERROR,
        category: ErrorCategory.DATABASE,
        originalError: error,
        context: { store: 'connectionsStore', action: 'deleteConnection', connectionId: id },
      });
      set({
        error: `Failed to delete connection: ${error}`,
        isLoading: false,
      });
      throw error;
    }
  },

  // Select a connection
  selectConnection: (id: string | null) => {
    set({ selectedConnectionId: id });
  },

  // Clear error message
  clearError: () => {
    set({ error: null });
  },
}));
