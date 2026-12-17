/**
 * Backend Commands Wrapper with Zod Validation
 *
 * This module provides type-safe wrappers for all Backend commands with runtime validation.
 * All responses from the Rust backend are validated using Zod schemas to ensure type safety.
 */

import { z } from 'zod';
import type { VocabEntry } from '../store/labelsFormat';
import { errorHandler, ErrorSeverity, ErrorCategory } from './errorHandler';
import { transport } from './transport';
// Type-only, so it is erased at build time and the store ↔ backend cycle stays a
// documentation one rather than a runtime one.
import type { AuthMethodInput } from '../store/connectionsStore';
import type { NewTabCwdStart } from './newTabCwd';

/**
 * Generic wrapper for Backend invoke with Zod validation
 */
async function invokeWithValidation<T>(
  command: string,
  schema: z.ZodType<T>,
  args?: Record<string, unknown>,
): Promise<T> {
  try {
    // Route through the active transport (Backend IPC, HTTP to rite-server, or the
    // dev mock). Callers and Zod schemas are identical across all three.
    const response = await transport().invoke(command, args);

    // Validate response with Zod
    const result = schema.safeParse(response);

    if (!result.success) {
      // Log validation error with details
      errorHandler.handle(`Backend command '${command}' returned invalid data`, {
        severity: ErrorSeverity.ERROR,
        category: ErrorCategory.VALIDATION,
        context: {
          command,
          args,
          validationErrors: result.error.issues,
          receivedData: response,
        },
      });

      throw new Error(`Invalid response from ${command}: ${result.error.message}`);
    }

    return result.data;
  } catch (error) {
    // Re-throw with context if it's not already a validation error
    if (error instanceof Error && !error.message.includes('Invalid response from')) {
      errorHandler.handle(`Backend command '${command}' failed`, {
        severity: ErrorSeverity.ERROR,
        category: ErrorCategory.UNKNOWN,
        originalError: error,
        context: { command, args },
      });
    }
    throw error;
  }
}

// ============================================================================
// Zod Schemas for Backend Command Responses
// ============================================================================

// Auth schemas
const BooleanSchema = z.boolean();
const StringSchema = z.string();

/** A public identity from the local SSH agent (connection form picker). */
const AgentIdentitySchema = z.object({
  name: z.string(),
  fingerprint: z.string(),
  algo: z.string(),
  hardware: z.boolean(),
});
export type AgentIdentity = z.infer<typeof AgentIdentitySchema>;
const AgentIdentityArraySchema = z.array(AgentIdentitySchema);
const NullableStringSchema = z.string().nullable();

const UnlockResponseSchema = z.object({
  type: z.enum(['success', 'invalidPassword', 'rateLimited']),
  waitSeconds: z.number().optional(),
});

// Settings schemas
const SettingsRecordSchema = z.record(z.string(), z.string());

/** The version handshake (ADR 0008), plus what the build is. */
const CapabilitiesSchema = z.object({
  version: z.string(),
  // `unknown` on a build made outside a checkout with no build argument — honest rather
  // than absent, so the row renders either way.
  commit: z.string().optional(),
  builtAt: z.string().optional(),
  apiVersion: z.number(),
  minClient: z.string(),
  // The release that set `minClient`. Absent on a server older than 0.3.1.
  minClientSince: z.string().optional(),
});
export type Capabilities = z.infer<typeof CapabilitiesSchema>;

// Connection schemas
const ConnectionInfoSchema = z.object({
  id: z.string(),
  name: z.string(),
  protocol: z.string(),
  hostname: z.string(),
  port: z.number(),
  username: z.string(),
  authType: z.string(),
  // ADR 0024 §6: a path names a file and is not a secret, so it comes back. Nor is the
  // fact that a passphrase is kept — only the passphrase itself is.
  keyPath: z.string().nullable().optional(),
  hasStoredPassphrase: z.boolean().optional(),
  hasStoredPassword: z.boolean().optional(),
  needsPassphrase: z.boolean().optional(),
  needsPassword: z.boolean().optional(),
  folder: z.string().nullable().optional(),
  color: z.string().nullable().optional(),
  icon: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
  /**
   * The labels this machine carries. ZOD STRIPS WHAT IT DOES NOT DECLARE, and this was
   * not declared — so every machine read through this schema came back without them,
   * however faithfully the core had sealed and returned them.
   *
   * It was invisible from both ends. `machine-labels.spec.ts` asserts against the ROUTE
   * and passed throughout; the screens that use them — the chips on a card, the library's
   * search, the collection's `Label ▾` filter, the picker's offers — all read an empty
   * list and had nothing to show, which looks like "nothing is labelled" rather than like
   * a bug. Found by a picker that offered no words for a machine that visibly had one.
   */
  labels: z.array(z.string()).optional(),
  sshKeepAliveOverride: z.string().nullable().optional(),
  sshKeepAliveInterval: z.number().nullable().optional(),
  preconnect: z.string().nullable().optional(),
  jump: z.string().nullable().optional(),
  forwards: z
    .array(
      z.object({
        forwardType: z.string().optional(),
        bindHost: z.string().nullable().optional(),
        localPort: z.number(),
        remoteHost: z.string(),
        remotePort: z.number(),
      }),
    )
    .optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  lastUsedAt: z.number().nullable().optional(),
});

const ConnectionInfoArraySchema = z.array(ConnectionInfoSchema);

// A running port forward, as returned by the backend.
const PortForwardInfoSchema = z.object({
  id: z.string(),
  connectionId: z.string(),
  bindHost: z.string(),
  localPort: z.number(),
  remoteHost: z.string(),
  remotePort: z.number(),
});
const PortForwardInfoArraySchema = z.array(PortForwardInfoSchema);
export type PortForwardInfo = z.infer<typeof PortForwardInfoSchema>;

// Captured output of a one-shot remote command (agentless dashboard detection).
const RemoteCommandOutputSchema = z.object({
  stdout: z.string(),
  stderr: z.string(),
  exitStatus: z.number().nullable(),
});
export type RemoteCommandOutput = z.infer<typeof RemoteCommandOutputSchema>;

/** An SSH endpoint the caller already decrypted (host + credentials). */
export interface QuickEndpoint {
  host: string;
  port: number;
  username: string;
  authMethod: AuthMethodInput;
}

/**
 * The decrypted target for an ad-hoc (accounts client-execute) operation, plus its
 * ProxyJump chain. The server can't read the collection blobs, so the browser
 * resolves the chain itself and sends the hops in outermost-first order — the order
 * the transport establishes them in.
 */
export interface QuickExecTarget extends QuickEndpoint {
  jumps?: QuickEndpoint[];
}

// SSH Config schemas
const SshConfigEntrySchema = z.object({
  host: z.string(),
  hostname: z.string().nullable(),
  user: z.string().nullable(),
  port: z.number().nullable(),
  identityFile: z.string().nullable(),
  serverAliveInterval: z.number().nullable(),
});

const SshConfigEntryArraySchema = z.array(SshConfigEntrySchema);

// Terminal schemas
const StringArraySchema = z.array(z.string());

// Password validation schema
const PasswordStrengthSchema = z.object({
  is_valid: z.boolean(),
  score: z.number(),
  feedback: z.array(z.string()),
});

// ============================================================================
// Type-Safe Backend Command Wrappers
// ============================================================================

// Auth Commands
export const BackendAuth = {
  /**
   * Check if this is the first run of the application
   */
  isFirstRun: () => invokeWithValidation('is_first_run', BooleanSchema),

  /**
   * Check if the application is currently locked
   */
  isLocked: () => invokeWithValidation('is_locked', BooleanSchema),

  /**
   * Setup the master password (first run)
   */
  setupMasterPassword: (password: string) =>
    invokeWithValidation('setup_master_password', z.null(), { password }),

  /** Change the local-vault master password (re-keys all connections). Throws a typed
   *  RiteHttpError on a wrong current password (401) or a too-weak new one (400). */
  changeMasterPassword: (oldPassword: string, newPassword: string) =>
    invokeWithValidation('change_master_password', z.null(), {
      old: oldPassword,
      new: newPassword,
    }),

  /**
   * Unlock the application with the master password
   */
  unlock: (password: string) => invokeWithValidation('unlock', UnlockResponseSchema, { password }),

  /**
   * Lock the application
   */
  lock: () => invokeWithValidation('lock', z.null()),

  /**
   * Validate password strength
   */
  validatePassword: (password: string) =>
    invokeWithValidation('validate_password', PasswordStrengthSchema, { password }),

  /**
   * Reset the database (DANGEROUS - only for UnlockScreen emergency reset)
   */
  resetDatabase: () => invokeWithValidation('reset_database', z.null()),
} as const;

// The workspace file (docs/LAYOUTS.md) — the split menu's presets, and what opens
// when you sit down. `text` is null where there is no file at all: presets and
// layouts are the machine's, so a shared server has neither and offers no substitute
// (ADR 0023). `path` says where the file is, so an editor can open it too.
const LayoutsFileSchema = z.object({
  text: z.string().nullable(),
  path: z.string().nullable(),
});

export const BackendLayouts = {
  get: () => invokeWithValidation('get_layouts', LayoutsFileSchema),
  put: (text: string) => invokeWithValidation('set_layouts', z.null(), { text }),
} as const;

/**
 * The names a person gave to conversations (ADR 0022 §6), on the machine.
 *
 * A document of its own and not a table in the workspace file: a mark is keyed to a
 * conversation a vendor's tool can rotate away, and Rite may prune what it owns while it
 * must not prune a person's config. JSON, because nobody edits this one by hand.
 */
export const BackendMarks = {
  get: () => invokeWithValidation('get_marks', LayoutsFileSchema),
  put: (text: string) => invokeWithValidation('set_marks', z.null(), { text }),
} as const;

/** The account's copy of the same, sealed client-side. See `BackendUserLayouts`. */
export const BackendUserMarks = {
  get: () =>
    invokeWithValidation(
      'user_marks_get',
      z.object({ blob: z.string().nullable(), updatedAt: z.number().nullable() }),
    ),
  set: (blob: string) => invokeWithValidation('user_marks_set', z.null(), { blob }),
} as const;

/** A person's snippets library, in the local vault. The same supports as the marks. */
export const BackendSnippets = {
  get: () => invokeWithValidation('get_snippets', LayoutsFileSchema),
  put: (text: string) => invokeWithValidation('set_snippets', z.null(), { text }),
} as const;

/** The account's copy of the snippets library, sealed client-side. */
export const BackendUserSnippets = {
  get: () =>
    invokeWithValidation(
      'user_snippets_get',
      z.object({ blob: z.string().nullable(), updatedAt: z.number().nullable() }),
    ),
  set: (blob: string) => invokeWithValidation('user_snippets_set', z.null(), { blob }),
} as const;

// Settings Commands
export const BackendSettings = {
  /**
   * Get all settings as a key-value record
   */
  getAllSettings: () => invokeWithValidation('get_all_settings', SettingsRecordSchema),

  /**
   * Get a specific setting by key
   */
  getSetting: (key: string) => invokeWithValidation('get_setting', NullableStringSchema, { key }),

  /**
   * Set a specific setting
   */
  setSetting: (key: string, value: string) =>
    invokeWithValidation('set_setting', z.null(), { key, value }),
} as const;

// Connection Commands
export const BackendConnections = {
  /**
   * Get all connections
   */
  getAllConnections: () => invokeWithValidation('get_all_connections', ConnectionInfoArraySchema),

  /**
   * Create a new connection
   */
  createConnection: (input: unknown) =>
    invokeWithValidation('create_connection', ConnectionInfoSchema, { input }),

  /**
   * Update an existing connection
   */
  updateConnection: (input: unknown) =>
    invokeWithValidation('update_connection', ConnectionInfoSchema, { input }),

  /**
   * Delete a connection by ID
   */
  deleteConnection: (id: string) => invokeWithValidation('delete_connection', z.null(), { id }),

  /**
   * Get default SSH config path (~/.ssh/config)
   */
  getDefaultSshConfigPath: () => invokeWithValidation('get_default_ssh_config_path', StringSchema),

  /**
   * Parse SSH config file and return entries for preview
   */
  parseSshConfig: (configPath: string) =>
    invokeWithValidation('parse_ssh_config', SshConfigEntryArraySchema, { configPath }),
} as const;

/** One trusted host, as the listing returns it. */
export const KnownHostSchema = z.object({
  id: z.string(),
  host: z.string(),
  port: z.number(),
  keyType: z.string(),
  /** What a person verifies out-of-band; the raw key is deliberately not served. */
  fingerprint: z.string(),
  addedAt: z.number(),
  lastSeenAt: z.number(),
});
const KnownHostsSchema = z.array(KnownHostSchema);
export type KnownHost = z.infer<typeof KnownHostSchema>;

// SSH host-key confirmation
export const BackendSsh = {
  /**
   * Trust the pending host key whose fingerprint the dialog showed, so the next connection
   * succeeds. `null` once trusted; another key on hold comes back instead, untrusted.
   */
  acceptHostKey: (host: string, port: number, fingerprint: string) =>
    invokeWithValidation(
      'accept_host_key',
      z.object({ keyType: z.string(), fingerprint: z.string() }).nullable(),
      { host, port, fingerprint },
    ),

  /** Drop a pending unknown host key (user declined). */
  rejectHostKey: (host: string, port: number) =>
    invokeWithValidation('reject_host_key', z.null(), { host, port }),

  /**
   * Every host this member trusts (ADR 0021, addendum).
   *
   * Scoped to the caller server-side, so there is no owner to pass — and nothing a
   * client could pass to read another member's trust, which is where a host they
   * connect to would otherwise leak.
   */
  listHostKeys: () => invokeWithValidation('list_host_keys', KnownHostsSchema, {}),

  /**
   * Forget one trusted host, which turns a legitimately rotated key back into a first
   * contact. A changed key is refused in every mode (ADR 0021 §3), so before this the
   * only way through was Quick SSH, which force-accepts before verification runs.
   */
  forgetHostKey: (host: string, port: number) =>
    invokeWithValidation('forget_host_key', z.null(), { host, port }),

  /**
   * Answer an in-flight keyboard-interactive challenge (2FA/PAM): one string per
   * prompt, or `null` to cancel the connection.
   */
  kbdInteractiveRespond: (challengeId: string, responses: string[] | null) =>
    invokeWithValidation('kbd_interactive_respond', z.object({ ok: z.boolean() }), {
      challengeId,
      responses,
    }),
} as const;

// Terminal Commands
export const BackendTerminal = {
  /**
   * Get list of installed shells
   */
  getInstalledShells: (shells: string[]) =>
    invokeWithValidation('get_installed_shells', StringArraySchema, { shells }),

  /**
   * List the public identities held by the local SSH agent (native-only —
   * powers the connection form's identity picker).
   */
  listAgentIdentities: () =>
    invokeWithValidation('list_agent_identities', AgentIdentityArraySchema, {}),

  /**
   * Connect to a terminal (SSH connection)
   *
   * `command` runs one program under the PTY instead of the login shell — an
   * adapter's resume line, for an agent pane (ADR 0022 §7.1). Omitted for every
   * terminal pane, which is what a shell is for.
   */
  connectTerminal: (connectionId: string, sessionSecret?: string, command?: string) =>
    invokeWithValidation('connect_terminal', StringSchema, {
      connectionId,
      sessionSecret,
      command,
    }),

  /**
   * Connect to a local terminal with custom shell.
   *
   * `start` says where, and carries at most one of two fields because they are two answers
   * to one question — see `utils/newTabCwd.ts`, which builds it.
   *
   * `inheritCwdFrom` names a session to start in the same directory as — splitting a pane
   * should leave you where you were. A session ID and not a path: the directory is read
   * from `/proc` on the machine the shell runs on, which this side of the wire cannot see,
   * and a client allowed to name any path would be choosing where a shared server spawns
   * a shell. The server also refuses a session the caller does not own.
   *
   * `cwd` is the other case, and the reason the first one is not enough: a directory the
   * client's own document named, for a client that runs its own shells. A shared instance
   * ignores it (`named_start_dir` in `rite-server`), so nothing a browser sends — and it
   * sends nothing — reaches the container's shell.
   */
  connectLocalTerminal: (shell?: string, start?: NewTabCwdStart) =>
    invokeWithValidation('connect_local_terminal', StringSchema, {
      shell,
      inheritCwdFrom: start?.inheritCwdFrom,
      cwd: start?.cwd,
    }),

  /**
   * A local PTY running ONE PROGRAM rather than a shell (ADR 0022 §7.1).
   *
   * The resume line of an agent on this machine. argv and not a string: it reaches
   * `execvp` as written, so a space or a quote in a project path is data rather than
   * syntax — the same reason the SSH side names the program at the channel.
   */
  connectLocalProgram: (argv: string[], cwd?: string) =>
    invokeWithValidation('connect_local_program', StringSchema, { argv, cwd }),

  /**
   * Run a pre-connect hook: a one-shot local command in a PTY, before SSH.
   * The returned session streams output and emits `terminal-exit` with the
   * command's exit code (0 = proceed to open the SSH session).
   */
  runPreconnect: (command: string) =>
    invokeWithValidation('run_preconnect', StringSchema, { command }),

  /**
   * Start a local port forward: bind `bindHost:localPort` and tunnel it over SSH
   * to `remoteHost:remotePort`. Returns the running forward (with its id).
   */
  startForward: (args: {
    connectionId: string;
    bindHost?: string;
    localPort: number;
    remoteHost: string;
    remotePort: number;
    /** A secret the client was asked for because this machine keeps none (ADR 0024 §4). */
    sessionSecret?: string;
  }) => invokeWithValidation('start_forward', PortForwardInfoSchema, args),

  /**
   * Start a local port forward on an ad-hoc target (accounts client-execute). The
   * vault variant resolves the connection by id; here the browser holds the only
   * plaintext, so it sends the target and its jump chain.
   */
  startQuickForward: (args: {
    connectionId: string;
    target: QuickExecTarget;
    /** See `quickSshConnect`. `connectionId` is echoed back, so it proves nothing. */
    origin?: { collectionId: string; itemId: string };
    bindHost?: string;
    localPort: number;
    remoteHost: string;
    remotePort: number;
  }) =>
    invokeWithValidation('start_quick_forward', PortForwardInfoSchema, {
      connectionId: args.connectionId,
      host: args.target.host,
      port: args.target.port,
      username: args.target.username,
      authMethod: args.target.authMethod,
      jumps: args.target.jumps ?? [],
      bindHost: args.bindHost,
      localPort: args.localPort,
      remoteHost: args.remoteHost,
      remotePort: args.remotePort,
      collectionId: args.origin?.collectionId,
      itemId: args.origin?.itemId,
    }),

  /** Stop a running port forward by id. */
  stopForward: (id: string) => invokeWithValidation('stop_forward', z.null(), { id }),

  /** List all running port forwards. */
  listForwards: () => invokeWithValidation('list_forwards', PortForwardInfoArraySchema, {}),

  /**
   * Run a one-shot command on a saved connection (vault path) and capture its
   * output — agentless machine-dashboard detection (`docker ps`, `systemctl …`).
   * Runs over its own short-lived SSH exec channel; never touches a live session.
   */
  machineExec: (connectionId: string, command: string, sessionSecret?: string) =>
    invokeWithValidation('machine_exec', RemoteCommandOutputSchema, {
      connectionId,
      command,
      sessionSecret,
    }),

  /**
   * Run a one-shot command on an ad-hoc target (accounts client-execute): the
   * browser passes the already-decrypted target and its resolved jump chain.
   */
  machineExecQuick: (
    target: QuickExecTarget,
    command: string,
    // See `quickSshConnect`. Same proof, because this is the same outbound connection
    // with a command in place of a shell.
    origin?: { collectionId: string; itemId: string },
  ) =>
    invokeWithValidation('machine_exec_quick', RemoteCommandOutputSchema, {
      host: target.host,
      port: target.port,
      username: target.username,
      authMethod: target.authMethod,
      jumps: target.jumps ?? [],
      command,
      collectionId: origin?.collectionId,
      itemId: origin?.itemId,
    }),

  /**
   * Agent discovery on a saved connection (ADR 0022 §4). One command per machine, asked
   * for explicitly — the same shape as `machineExec`, on its own route because it answers
   * to its own gate: an administrator may allow container listings while refusing to let
   * the product enumerate home directories.
   */
  agentProbe: (connectionId: string, command: string, sessionSecret?: string) =>
    invokeWithValidation('agent_probe', RemoteCommandOutputSchema, {
      connectionId,
      command,
      sessionSecret,
    }),

  /**
   * Agent discovery on THIS machine (ADR 0022 §4).
   *
   * No connection and no credential: the CLIs are on the computer in front of the
   * person, so there is nothing to unlock and nothing to reach. A desktop window serves
   * this itself in every context, including one signed into an instance; a deployed
   * instance refuses it, because its "local" is the container the server runs in.
   */
  agentProbeLocal: (command: string) =>
    invokeWithValidation('agent_probe_local', RemoteCommandOutputSchema, { command }),

  /**
   * Removing one conversation, on the three routes discovery already takes.
   *
   * SAME GATE, NO SECOND SWITCH (see `agent_manage` in rite-server): a gate decides
   * whether Rite generates the traffic, never what a person may do on a host — anyone
   * who can open a terminal pane there can type `rm`. Named apart from `probe` all the
   * same, because a route that runs `rm` under a name that means "look" is a lie to
   * whoever reads a log.
   */
  agentManage: (connectionId: string, command: string, sessionSecret?: string) =>
    invokeWithValidation('agent_manage', RemoteCommandOutputSchema, {
      connectionId,
      command,
      sessionSecret,
    }),

  /** Removing one conversation on THIS machine. See `agentProbeLocal`. */
  agentManageLocal: (command: string) =>
    invokeWithValidation('agent_manage_local', RemoteCommandOutputSchema, { command }),

  /** Removing one conversation on an ad-hoc target. See `machineExecQuick`. */
  agentManageQuick: (
    target: QuickExecTarget,
    command: string,
    origin?: { collectionId: string; itemId: string },
  ) =>
    invokeWithValidation('agent_manage_quick', RemoteCommandOutputSchema, {
      host: target.host,
      port: target.port,
      username: target.username,
      authMethod: target.authMethod,
      jumps: target.jumps ?? [],
      command,
      collectionId: origin?.collectionId,
      itemId: origin?.itemId,
    }),

  /** The same discovery on an ad-hoc target. See `machineExecQuick` for the origin. */
  agentProbeQuick: (
    target: QuickExecTarget,
    command: string,
    origin?: { collectionId: string; itemId: string },
  ) =>
    invokeWithValidation('agent_probe_quick', RemoteCommandOutputSchema, {
      host: target.host,
      port: target.port,
      username: target.username,
      authMethod: target.authMethod,
      jumps: target.jumps ?? [],
      command,
      collectionId: origin?.collectionId,
      itemId: origin?.itemId,
    }),

  /**
   * Quick SSH proper: a host typed into the dialog, never saved. Its key is recorded
   * without being verified first (ADR 0021 §5), which is what `acceptAnyHostKey` asks
   * for; `quickSshConnect` below, a saved machine, is verified.
   */
  quickSshTyped: (host: string, username: string, port: number, authMethod: AuthMethodInput) =>
    invokeWithValidation('quick_ssh_connect', StringSchema, {
      host,
      username,
      port,
      authMethod,
      jumps: [],
      acceptAnyHostKey: true,
    }),

  /**
   * Open a saved machine the client decrypted (a collection item in a server context).
   * Its host key is verified like any saved connection's: an unknown one raises the
   * trust dialog, a changed one is refused.
   */
  quickSshConnect: (
    host: string,
    username: string,
    port: number,
    // The shared union (`AuthMethodInput`), not a fourth copy of it: this one had drifted
    // out of date the moment a variant was added, and the compiler said so.
    authMethod: AuthMethodInput,
    // Resolved ProxyJump chain, outermost-first. Quick SSH proper has none; the
    // accounts source passes the hops it decrypted client-side.
    jumps: QuickEndpoint[] = [],
    // Where the target came from, when it came from a collection. A server that forbids
    // ad-hoc Quick SSH still has to open saved connections, and zero-knowledge means both
    // arrive here as a decrypted host — so a saved one says which item it is, and the
    // server checks that against this caller's membership (`quick_ssh` in rite-server).
    origin?: { collectionId: string; itemId: string },
    // See `connectTerminal`. This is the route a browser reaches a collection's machine
    // by, so an agent pane in the web UI passes its resume line here.
    command?: string,
  ) =>
    invokeWithValidation('quick_ssh_connect', StringSchema, {
      host,
      username,
      port,
      authMethod,
      jumps,
      collectionId: origin?.collectionId,
      itemId: origin?.itemId,
      command,
    }),

  /**
   * Send input to a terminal session
   */
  sendTerminalInput: (sessionId: string, data: number[]) =>
    invokeWithValidation('send_terminal_input', z.null(), { sessionId, data }),

  /**
   * Resize a terminal session
   */
  resizeTerminal: (sessionId: string, cols: number, rows: number) =>
    invokeWithValidation('resize_terminal', z.null(), { sessionId, cols, rows }),

  /**
   * Claim the initial output buffer for a terminal session.
   * Returns base64-encoded bytes that arrived before the frontend registered
   * its listener, and switches the session to streaming mode.
   */
  claimSessionOutput: (sessionId: string) =>
    invokeWithValidation('claim_session_output', z.string(), { sessionId }),

  /**
   * Disconnect a terminal session
   */
  disconnectTerminal: (sessionId: string) =>
    invokeWithValidation('disconnect_terminal', z.null(), { sessionId }),
} as const;

// ============================================================================
// Unified Backend API
// ============================================================================

/**
 * Type-safe Backend API with runtime validation
 *
 * Usage:
 * ```ts
 * import { Backend } from '@/utils/backend';
 *
 * // Auth
 * const isFirstRun = await Backend.Auth.isFirstRun();
 *
 * // Settings
 * const settings = await Backend.Settings.getAllSettings();
 *
 * // Connections
 * const connections = await Backend.Connections.getAllConnections();
 *
 * // Terminal
 * const sessionId = await Backend.Terminal.connectTerminal(connectionId);
 * ```
 */
// Server accounts (ADR 0010) — shared-server login/bootstrap/session.
const KdfParamsSchema = z.object({ mem: z.number(), iter: z.number(), par: z.number() });
const ServerModeSchema = z.object({
  accounts: z.boolean(),
  needsBootstrap: z.boolean(),
  instanceName: z.string().nullable().optional(),
  // Whether the client may persist the vault key in sessionStorage (default true
  // when absent). Admin-controlled; still zero-knowledge (key stays in the browser).
  sessionPersistence: z.boolean().optional(),
  // Which surfaces this deployment serves (default true when absent). serveAdmin
  // gates the admin console; serveWebui gates the client workspace.
  serveAdmin: z.boolean().optional(),
  serveWebui: z.boolean().optional(),
  // Server-governed client capabilities (mock "Client capabilities"): the shell used for
  // terminals on this server, and whether ad-hoc Quick SSH is allowed (off by default).
  defaultShell: z.string().optional(),
  // The shells this instance actually has, probed rather than assumed: a minimal server
  // image holds two of the four Rite knows about. Absent ⇒ an older server that never
  // probed, and the client offers no choice rather than guessing.
  shells: z.array(z.string()).optional(),
  // Whether a member may deviate from `defaultShell` within `shells`. Off/absent ⇒ the
  // default is the only shell, which is how every server behaved before this existed.
  allowShellChoice: z.boolean().optional(),
  // Whether a member may open a shell ON this instance, and whether a pre-connect hook may
  // run there. Off/absent ⇒ refused: either is a command run as the server's own user.
  allowInstanceShell: z.boolean().optional(),
  allowInstancePreconnect: z.boolean().optional(),
  // ADR 0024 §4. Permissive when absent, which is also the server's default: forbidding a
  // stored passphrase while Rite stores passwords would be the appearance of hardening.
  allowSecretStorage: z.boolean().optional(),
  allowSecretReveal: z.boolean().optional(),
  allowQuickSsh: z.boolean().optional(),
  /** How the server verifies host keys for the connections it opens, for everyone. */
  hostKeyVerification: z.string().optional(),
  // Self-service registration (ADR 0015): when on, the sign-in screen offers "Create an
  // account". Off/absent ⇒ invite-only (admin-provisioned or enrollment token).
  openRegistration: z.boolean().optional(),
  // Master switch for the invitation-token path (mint + redeem). Default true when absent —
  // independent of openRegistration (tokens are the invite-only path). Enforced server-side.
  allowInvitations: z.boolean().optional(),
  // UX safety policy: when on, the client confirms every account role change. Default false.
  confirmRoleChange: z.boolean().optional(),
  // Machine health-check policy (ADR 0017): passive "last seen" + governed active probing.
  healthcheck: z
    .object({
      passiveStatus: z.boolean(),
      active: z.enum(['off', 'on-demand', 'full', 'client-choice']),
      methods: z.array(z.string()),
      restrictUsers: z.array(z.string()),
      minInterval: z.number(),
    })
    .optional(),
  // This server's own TLS leaf fingerprint (hex) for out-of-band pinning; null behind a
  // reverse proxy (rite-server doesn't terminate TLS then).
  hostKey: z.string().nullable().optional(),
  // Settings this instance holds as code (ADR 0020), mapped to where each was declared —
  // a file path or an environment variable. The console renders these locked and says
  // which, rather than offering a control whose change the server would refuse.
  managed: z.record(z.string(), z.string()).optional(),
  // Machine-dashboard policy (ADR 0019). Governs only the cards that execute on a host —
  // containers and services. Absent ⇒ both shells allowed, which is what a server that has
  // never been configured means.
  dashboardPolicy: z
    .object({
      webui: z.boolean(),
      clients: z.boolean(),
      minInterval: z.number(),
    })
    .optional(),
  // Collection governance policy (admin → Collections). Absent ⇒ permissive defaults.
  // Where the agent manager may discover and read (ADR 0022 §3). Its own key rather than
  // `dashboardPolicy`: allowing `docker ps` is not the same decision as allowing a home
  // directory to be enumerated. No `minInterval` — discovery is explicit, never periodic.
  agentPolicy: z
    .object({
      webui: z.boolean(),
      clients: z.boolean(),
    })
    .optional(),
  // Where layouts may be used (ADR 0027): `webui` for a browser, `clients` for a desktop
  // window signed into this instance. Absent ⇒ both, like a server never configured.
  // Policy only — the blob is sealed client-side, so the server cannot enforce it.
  layoutsPolicy: z
    .object({
      webui: z.boolean(),
      clients: z.boolean(),
    })
    .optional(),
  collectionPolicy: z
    .object({
      allowCreate: z.boolean(),
      allowSharingOutsideTeams: z.boolean(),
      maxMembers: z.number(),
      defaultRole: z.enum(['viewer', 'editor']),
    })
    .optional(),
});
export type HealthcheckPolicy = NonNullable<z.infer<typeof ServerModeSchema>['healthcheck']>;
export type CollectionPolicy = NonNullable<z.infer<typeof ServerModeSchema>['collectionPolicy']>;
export type DashboardPolicy = NonNullable<z.infer<typeof ServerModeSchema>['dashboardPolicy']>;
export type LayoutsPolicy = NonNullable<z.infer<typeof ServerModeSchema>['layoutsPolicy']>;
export type AgentPolicy = NonNullable<z.infer<typeof ServerModeSchema>['agentPolicy']>;
// Active health-check probe (ADR 0017). The client sends host:port (decrypted from its own
// blob) per target; the server returns a reachability verdict. `unsupported` ≠ `down` — it
// means the method can't run (e.g. icmp without privileges), so the UI won't paint it offline.
export type ProbeMethod = 'tcp-connect' | 'icmp' | 'ssh-handshake';
export type ProbeTarget = { id: string; host: string; port: number; method?: ProbeMethod };
const HealthProbeSchema = z.object({
  results: z.array(
    z.object({
      id: z.string(),
      status: z.enum(['up', 'down', 'unsupported']),
      latencyMs: z.number().nullable(),
    }),
  ),
});
export type HealthProbeResult = z.infer<typeof HealthProbeSchema>['results'][number];
const PreloginSchema = z.object({ salt: z.string(), params: KdfParamsSchema });
const ServerUserSchema = z.object({
  // True while the account still uses an admin-set password (first login / after reset):
  // the client must force a password change before proceeding.
  mustChangePassword: z.boolean().optional(),
  id: z.string(),
  username: z.string(),
  role: z.enum(['admin', 'manager', 'user']),
  status: z.string(),
  createdAt: z.number(),
});
// Per-user vault key material (ADR 0011): the KDF salt + wrapped user key. Null
// for a user provisioned without a vault. Ciphertext only — safe to hand back.
const VaultSchema = z
  .object({
    kdfMasterSalt: z.string(),
    protectedUserKey: z.string(),
    publicKey: z.string(),
    protectedPrivateKey: z.string(),
  })
  .nullable();
const LoginResultSchema = z.object({
  token: z.string(),
  user: ServerUserSchema,
  vault: VaultSchema,
});
const MeSchema = z.object({ user: ServerUserSchema, vault: VaultSchema });

export type ServerMode = z.infer<typeof ServerModeSchema>;
export type ServerUser = z.infer<typeof ServerUserSchema>;
export type VaultKeyBlob = z.infer<typeof VaultSchema>;

export const BackendServer = {
  /** Whether this endpoint is a shared server and if it still needs its admin. */
  mode: () => invokeWithValidation('server_mode', ServerModeSchema),
  /**
   * What is serving this page: its release, the build it was made from, and the API it
   * speaks (ADR 0008). One source — the binary that served the bundle — so the two cannot
   * disagree about which they are, which a version compiled into the frontend would allow.
   */
  capabilities: () => invokeWithValidation('server_capabilities', CapabilitiesSchema),
  /** KDF salt + params for a username (to derive the auth hash client-side). */
  prelogin: (username: string) =>
    invokeWithValidation('server_prelogin', PreloginSchema, { username }),
  login: (username: string, authHash: string) =>
    invokeWithValidation('server_login', LoginResultSchema, { username, authHash }),
  bootstrap: (
    username: string,
    salt: string,
    params: unknown,
    authHash: string,
    vault: {
      masterSalt: string;
      protectedUserKey: string;
      publicKey: string;
      protectedPrivateKey: string;
    },
  ) =>
    invokeWithValidation('server_bootstrap', LoginResultSchema, {
      username,
      salt,
      params,
      authHash,
      ...vault,
    }),
  /** Self-service signup (ADR 0015; same crypto payload as bootstrap). With a `token` it redeems
   *  an invitation (role/team recipe applied, bypasses open_registration); without one it's the
   *  opt-in signup (role `user`, 403 when open registration is off). Returns a session. */
  register: (
    username: string,
    salt: string,
    params: unknown,
    authHash: string,
    vault: {
      masterSalt: string;
      protectedUserKey: string;
      publicKey: string;
      protectedPrivateKey: string;
    },
    token?: string,
  ) =>
    invokeWithValidation('server_register', LoginResultSchema, {
      username,
      salt,
      params,
      authHash,
      ...vault,
      ...(token ? { token } : {}),
    }),
  logout: () => invokeWithValidation('server_logout', z.null()),
  me: () => invokeWithValidation('server_me', MeSchema),
  /** Replace my own password + vault (first login / after reset). New keypair; server never
   *  sees the password. Authenticated. */
  changePassword: (
    salt: string,
    params: unknown,
    authHash: string,
    vault: {
      masterSalt: string;
      protectedUserKey: string;
      publicKey: string;
      protectedPrivateKey: string;
    },
  ) =>
    invokeWithValidation('server_change_password', z.null(), {
      salt,
      params,
      authHash,
      ...vault,
    }),
  /** On-demand active health-check (ADR 0017). Governed by the server policy — may be refused
   *  (probing off / not permitted) or rate-limited; callers should degrade gracefully. */
  probeHealth: (targets: ProbeTarget[]) =>
    invokeWithValidation('server_probe_health', HealthProbeSchema, {
      targets: targets as unknown as Record<string, unknown>[],
    }),
} as const;

// Admin (server mode, role=admin) — account management.
const CollectionSummarySchema = z.object({
  id: z.string(),
  createdAt: z.number(),
  memberCount: z.number(),
  itemCount: z.number(),
  // Opaque name/colour blob; an admin holding the group escrow can decrypt it.
  nameEnc: z.string(),
  // Admin-group escrow (ADR 0016): metaKey sealed to the group pubkey → admins can
  // decrypt the name. Null for un-escrowed collections (pre-split / no group yet).
  metaKeyGroupEnc: z.string().nullable().optional(),
  groupEpoch: z.number().nullable().optional(),
});
export type CollectionSummary = z.infer<typeof CollectionSummarySchema>;

// Admin-group escrow schemas (ADR 0016 split-key model).
const AdminGroupKeySchema = z.object({ epoch: z.number(), publicKey: z.string() });
const AdminGroupGrantSchema = z.object({ epoch: z.number(), protectedPrivateKey: z.string() });
const AdminKeySchema = z.object({
  userId: z.string(),
  username: z.string(),
  publicKey: z.string(),
});
export type AdminGroupKey = z.infer<typeof AdminGroupKeySchema>;
export type AdminKey = z.infer<typeof AdminKeySchema>;

// Enrollment tokens (ADR 0015 phase 3). Only the display prefix + metadata come back — never the
// plaintext (that is shown once on mint). `consumedAt`/`expiresAt` are epoch seconds or null.
const EnrollmentTokenSchema = z.object({
  id: z.string(),
  prefix: z.string(),
  role: z.enum(['admin', 'manager', 'user']),
  teams: z.array(z.object({ teamId: z.string(), teamRole: z.enum(['admin', 'member']) })),
  expiresAt: z.number().nullable(),
  createdAt: z.number(),
  consumedAt: z.number().nullable(),
});
const MintedTokenSchema = z.object({ token: z.string(), info: EnrollmentTokenSchema });
export type EnrollmentToken = z.infer<typeof EnrollmentTokenSchema>;
export type MintedToken = z.infer<typeof MintedTokenSchema>;

export const BackendAdmin = {
  listUsers: () => invokeWithValidation('admin_list_users', z.array(ServerUserSchema)),
  createUser: (
    username: string,
    salt: string,
    params: unknown,
    authHash: string,
    role: string,
    vault: {
      masterSalt: string;
      protectedUserKey: string;
      publicKey: string;
      protectedPrivateKey: string;
    },
  ) =>
    invokeWithValidation('admin_create_user', ServerUserSchema, {
      username,
      salt,
      params,
      authHash,
      role,
      ...vault,
    }),
  setStatus: (id: string, status: 'active' | 'disabled') =>
    invokeWithValidation('admin_set_status', z.null(), { id, status }),
  // Change a user's role (admin-only in practice; the server enforces the owner rule). Admins may
  // promote up to admin — the caller must then seal the Admin-group key to the new admin.
  setRole: (id: string, role: 'user' | 'manager' | 'admin') =>
    invokeWithValidation('admin_set_role', z.null(), { id, role }),
  /** Reset a user's access (admin): re-provision a temp vault + wipe their sharing crypto.
   *  Keeps username/role/teams; the user sets their own password at next login. */
  resetUser: (
    id: string,
    salt: string,
    params: unknown,
    authHash: string,
    vault: {
      masterSalt: string;
      protectedUserKey: string;
      publicKey: string;
      protectedPrivateKey: string;
    },
  ) => invokeWithValidation('admin_reset_user', z.null(), { id, salt, params, authHash, ...vault }),
  deleteUser: (id: string) => invokeWithValidation('admin_delete_user', z.null(), { id }),
  /** Set the global instance name shown to every user (org-admin only). */
  setInstanceName: (name: string) => invokeWithValidation('admin_set_instance', z.null(), { name }),
  /** Toggle client vault-key session persistence for the whole server (org-admin). */
  setSessionPersistence: (enabled: boolean) =>
    invokeWithValidation('admin_set_session_persistence', z.null(), { enabled }),
  /** Set the server's default shell for terminals (org-admin). */
  setDefaultShell: (shell: string) =>
    invokeWithValidation('admin_set_default_shell', z.null(), { shell }),
  /** Let members pick their own shell among the ones this instance offers (org-admin). */
  setShellChoice: (enabled: boolean) =>
    invokeWithValidation('admin_set_shell_choice', z.null(), { enabled }),
  /** How this server verifies host keys, for every connection it opens (org-admin). */
  setHostKeyMode: (mode: 'strict' | 'warn' | 'accept') =>
    invokeWithValidation('admin_set_host_key_mode', z.null(), { mode }),
  /** Let members keep a key passphrase in their vault, or have it asked each time. */
  setSecretStorage: (enabled: boolean) =>
    invokeWithValidation('admin_set_secret_storage', z.null(), { enabled }),
  /** Let a member read a stored secret back (ADR 0024 §4-5). */
  setSecretReveal: (enabled: boolean) =>
    invokeWithValidation('admin_set_secret_reveal', z.null(), { enabled }),
  /** Allow/forbid a shell on the instance itself (org-admin). */
  setInstanceShell: (enabled: boolean) =>
    invokeWithValidation('admin_set_instance_shell', z.null(), { enabled }),
  /** Allow/forbid a pre-connect hook run on the instance itself (org-admin). */
  setInstancePreconnect: (enabled: boolean) =>
    invokeWithValidation('admin_set_instance_preconnect', z.null(), { enabled }),
  /** Allow/forbid ad-hoc Quick SSH from the toolbar (org-admin). */
  setQuickSsh: (enabled: boolean) =>
    invokeWithValidation('admin_set_quick_ssh', z.null(), { enabled }),
  /** Turn self-service registration on/off (org-admin only, ADR 0015). */
  setOpenRegistration: (enabled: boolean) =>
    invokeWithValidation('admin_set_open_registration', z.null(), { enabled }),
  /** Master switch for invitation tokens — mint + redeem (org-admin only). Enforced server-side. */
  setAllowInvitations: (enabled: boolean) =>
    invokeWithValidation('admin_set_allow_invitations', z.null(), { enabled }),
  /** Turn the client's "confirm every role change" safety prompt on/off (org-admin only). */
  setConfirmRoleChange: (enabled: boolean) =>
    invokeWithValidation('admin_set_confirm_role_change', z.null(), { enabled }),

  // Enrollment tokens (ADR 0015 phase 3). Admin + manager; a manager may mint user tokens only.
  listEnrollmentTokens: () =>
    invokeWithValidation('admin_list_enrollment_tokens', z.array(EnrollmentTokenSchema)),
  /** Mint a token; returns the plaintext ONCE (+ its stored info). */
  createEnrollmentToken: (spec: {
    role: 'user' | 'manager';
    teams: { teamId: string; teamRole: 'admin' | 'member' }[];
    expiresInSecs: number | null;
  }) =>
    invokeWithValidation(
      'admin_create_enrollment_token',
      MintedTokenSchema,
      spec as unknown as Record<string, unknown>,
    ),
  revokeEnrollmentToken: (id: string) =>
    invokeWithValidation('admin_revoke_enrollment_token', z.null(), { id }),
  /** Set the machine health-check policy (org-admin). Sends the whole policy object. */
  setHealthcheck: (policy: HealthcheckPolicy) =>
    invokeWithValidation(
      'admin_set_healthcheck',
      z.null(),
      policy as unknown as Record<string, unknown>,
    ),
  /** Set the layouts policy (org-admin, ADR 0027): where layouts may be used. */
  setLayoutsPolicy: (policy: LayoutsPolicy) =>
    invokeWithValidation(
      'admin_set_layouts_policy',
      z.null(),
      policy as unknown as Record<string, unknown>,
    ),
  /** Set the machine-dashboard policy (org-admin, ADR 0019). Sends the whole policy object. */
  setDashboardPolicy: (policy: DashboardPolicy) =>
    invokeWithValidation(
      'admin_set_dashboard_policy',
      z.null(),
      policy as unknown as Record<string, unknown>,
    ),
  /** Set the agent-manager policy (org-admin, ADR 0022). Sends the whole policy object. */
  setAgentPolicy: (policy: AgentPolicy) =>
    invokeWithValidation(
      'admin_set_agent_policy',
      z.null(),
      policy as unknown as Record<string, unknown>,
    ),
  /** Set the collection governance policy (org-admin). Sends the whole policy object. */
  setCollectionPolicy: (policy: CollectionPolicy) =>
    invokeWithValidation(
      'admin_set_collection_policy',
      z.null(),
      policy as unknown as Record<string, unknown>,
    ),

  // Collections governance (admin). Names stay encrypted — counts/membership only.
  listCollections: () =>
    invokeWithValidation('admin_list_collections', z.array(CollectionSummarySchema)),
  collectionMembers: (id: string) =>
    invokeWithValidation('admin_collection_members', z.array(CollectionMemberSchema), { id }),
  removeCollectionMember: (id: string, userId: string) =>
    invokeWithValidation('admin_remove_collection_member', z.null(), { id, userId }),
  deleteCollection: (id: string) =>
    invokeWithValidation('admin_delete_collection', z.null(), { id }),

  // Admin-group escrow (ADR 0016 split-key). Lets admins read collection names +
  // roster-add without ever holding item keys. The server stores only sealed blobs.
  /** The current Admin-group public key + epoch (null if never bootstrapped). */
  groupKey: () => invokeWithValidation('admin_group_key', AdminGroupKeySchema.nullable()),
  /** This admin's sealed group private key for the current epoch (null if no grant yet). */
  groupGrant: () => invokeWithValidation('admin_group_grant', AdminGroupGrantSchema.nullable()),
  /** Admins with published public keys — recipients for group grants. */
  listAdmins: () => invokeWithValidation('admin_list_admins', z.array(AdminKeySchema)),
  /** Bootstrap or rotate the group: new epoch pubkey + the priv sealed to each admin. */
  setGroupKey: (
    epoch: number,
    publicKey: string,
    grants: { userId: string; protectedPrivateKey: string }[],
  ) => invokeWithValidation('admin_set_group_key', z.null(), { epoch, publicKey, grants }),
  /** Grant a newly-added admin the current group private key (O(1), no rotation). */
  grantAdmin: (userId: string, protectedPrivateKey: string) =>
    invokeWithValidation('admin_grant_admin', z.null(), { userId, protectedPrivateKey }),
  /** Re-seal a collection's metaKey escrow to a group epoch (rotation step). */
  setEscrow: (id: string, metaKeyGroupEnc: string, groupEpoch: number) =>
    invokeWithValidation('admin_set_escrow', z.null(), { id, metaKeyGroupEnc, groupEpoch }),
  /** Roster meta-add: grant name/roster access by sealing only the metaKey. */
  addCollectionMemberMeta: (id: string, userId: string, protectedMetaKey: string) =>
    invokeWithValidation('admin_add_collection_member', z.null(), { id, userId, protectedMetaKey }),
} as const;

// Context multiplexer (ADR 0012) — the native client's roster of contexts.
const RemoteServerSchema = z.object({
  id: z.string(),
  url: z.string(),
  label: z.string(),
  certFingerprint: z.string().optional(),
  icon: z.string().optional(), // emoji or data: image URI (device-local, ADR 0014)
});
const ContextSchema = z.object({
  active: z.union([z.literal('local'), RemoteServerSchema]),
  roster: z.array(RemoteServerSchema),
});
// A self-signed remote returns `trusted: false` + the fingerprint to confirm;
// a real cert returns `trusted: true` (fingerprint null); loopback http too.
const ProbeSchema = z.object({ trusted: z.boolean(), fingerprint: z.string().nullable() });
const VaultStatusSchema = z.object({ unlocked: z.boolean() });
export type RemoteServer = z.infer<typeof RemoteServerSchema>;
export type ContextState = z.infer<typeof ContextSchema>;
export type ProbeResult = z.infer<typeof ProbeSchema>;

export const BackendContext = {
  get: () => invokeWithValidation('context_get', ContextSchema),
  addServer: (url: string, label?: string) =>
    invokeWithValidation('context_add_server', RemoteServerSchema, { url, label }),
  /** Edit a roster server's URL/label. A changed URL clears its pinned cert (re-pin on connect). */
  updateServer: (id: string, url: string, label?: string) =>
    invokeWithValidation('context_update_server', RemoteServerSchema, { id, url, label }),
  removeServer: (id: string) => invokeWithValidation('context_remove_server', z.null(), { id }),
  /** `'local'` or a roster server id. */
  setActive: (server: string) => invokeWithValidation('context_set_active', z.null(), { server }),
  /** Probe a remote's TLS cert (TOFU) before adding a self-signed server. */
  probe: (url: string) => invokeWithValidation('context_probe', ProbeSchema, { url }),
  /** Pin a confirmed self-signed cert fingerprint for a roster server. */
  pinServer: (id: string, fingerprint: string) =>
    invokeWithValidation('context_pin_server', z.null(), { id, fingerprint }),
  /** Set (or clear, with undefined) a server's device-local icon (emoji or data: image URI). */
  setServerIcon: (id: string, icon?: string) =>
    invokeWithValidation('context_set_server_icon', z.null(), { id, icon: icon ?? null }),
  /** Hand the unwrapped vault key to the trusted local server (ADR 0011). */
  vaultUnlock: (userKeyHex: string, autoLockSecs?: number) =>
    invokeWithValidation('context_vault_unlock', z.null(), { userKey: userKeyHex, autoLockSecs }),
  /** Whether the local server still holds the vault key (survives reloads). */
  vaultStatus: () => invokeWithValidation('context_vault_status', VaultStatusSchema),
  /** Zeroize the held vault key (explicit lock). */
  vaultLock: () => invokeWithValidation('context_vault_lock', z.null()),
} as const;

// Teams / RBAC (product-model.md). Keyless rosters — sharing lives in collections (ADR 0016).
const TeamRoleSchema = z.enum(['admin', 'member']);
const TeamSchema = z.object({ id: z.string(), name: z.string(), createdAt: z.number() });
const TeamPageSchema = z.object({ teams: z.array(TeamSchema), total: z.number() });
const TeamMemberSchema = z.object({
  userId: z.string(),
  username: z.string(),
  role: TeamRoleSchema,
  publicKey: z.string().nullable().optional(),
});
const UserTeamSchema = z.object({
  id: z.string(),
  name: z.string(),
  role: TeamRoleSchema,
});
export type Team = z.infer<typeof TeamSchema>;
export type TeamMember = z.infer<typeof TeamMemberSchema>;
export type UserTeam = z.infer<typeof UserTeamSchema>;
export type TeamRole = z.infer<typeof TeamRoleSchema>;

export const BackendTeams = {
  /** All teams (org-admin). */
  /**
   * One page of teams, filtered by name. `total` is the count after the filter and before
   * the cut, which is what a pager needs to say "page 2 of 7".
   */
  page: (query: string, limit: number, offset: number) =>
    invokeWithValidation('admin_list_teams', TeamPageSchema, { query, limit, offset }),
  /**
   * Every team, for a picker that has to offer all of them (invitations). It asks for the
   * server's ceiling rather than "all": past 200 the picker is the wrong control and needs
   * a search of its own, and silently truncating is better than shipping a 2000-row select.
   */
  listAll: async () => (await Backend.Teams.page('', 200, 0)).teams,
  create: (name: string) => invokeWithValidation('admin_create_team', TeamSchema, { name }),
  remove: (id: string) => invokeWithValidation('admin_delete_team', z.null(), { id }),
  /** Teams the caller belongs to (keyless roster). */
  mine: () => invokeWithValidation('teams_mine', z.array(UserTeamSchema)),
  members: (id: string) => invokeWithValidation('team_members', z.array(TeamMemberSchema), { id }),
  addMember: (id: string, userId: string, role: TeamRole) =>
    invokeWithValidation('team_add_member', z.null(), { id, userId, role }),
  removeMember: (id: string, userId: string) =>
    invokeWithValidation('team_remove_member', z.null(), { id, userId }),
} as const;

// Per-user zero-knowledge connection blobs (ADR 0011). The browser encrypts/
// decrypts with its userKey; the server stores opaque v1.* blobs.
const ConnBlobSchema = z.object({
  id: z.string(),
  blob: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export const BackendVault = {
  connections: () => invokeWithValidation('vault_conn_list', z.array(ConnBlobSchema)),
  createConnection: (blob: string) =>
    invokeWithValidation('vault_conn_create', ConnBlobSchema, { blob }),
  updateConnection: (id: string, blob: string) =>
    invokeWithValidation('vault_conn_update', z.null(), { id, blob }),
  deleteConnection: (id: string) => invokeWithValidation('vault_conn_delete', z.null(), { id }),
} as const;

// Collections — the unified sharing primitive (ADR 0016). A collection carries a
// symmetric key sealed to each member; the browser unwraps it and de/encrypts the
// name+items. Roles gate writes (editor) and management (owner); ≥1 owner enforced.
const CollectionRoleSchema = z.enum(['owner', 'editor', 'viewer']);
// The org people directory that feeds the member picker (member-visible; ADR 0016).
const DirectoryEntrySchema = z.object({
  id: z.string(),
  username: z.string(),
  publicKey: z.string().nullable().optional(),
});
// A collection I belong to, with my sealed copies of its keys (nameEnc is opaque).
// Split-key model (ADR 0016): protectedMetaKey unwraps the name/colour, protectedItemsKey
// the machines. protectedItemsKey is null for a roster-only member (admin meta-add) until
// a member seals machine access.
const UserCollectionSchema = z.object({
  id: z.string(),
  nameEnc: z.string(),
  role: CollectionRoleSchema,
  protectedMetaKey: z.string(),
  protectedItemsKey: z.string().nullable(),
  createdAt: z.number(),
  // Offer-to-team discovery (ADR 0016): the team it's offered to + a plaintext label, or null.
  teamId: z.string().nullable().optional(),
  discoveryLabel: z.string().nullable().optional(),
  // The collection Board — an opaque itemsKey-encrypted blob of cards, or null. Read
  // comes inline here; writes go through setBoard.
  boardEnc: z.string().nullable().optional(),
});
// A collection offered to a team I belong to (discovery). Only the plaintext label is exposed.
const OfferedCollectionSchema = z.object({
  id: z.string(),
  teamId: z.string(),
  teamName: z.string(),
  discoveryLabel: z.string(),
  memberRole: CollectionRoleSchema.nullable(),
});
const CollectionMemberSchema = z.object({
  userId: z.string(),
  username: z.string(),
  role: CollectionRoleSchema,
  publicKey: z.string().nullable().optional(),
  // False for a roster-only member (admin meta-add) awaiting machine access.
  hasItemsKey: z.boolean().optional(),
});
// A pending access request I can grant (I own/edit the collection). Inbox item.
const IncomingRequestSchema = z.object({
  collectionId: z.string(),
  userId: z.string(),
  username: z.string(),
  publicKey: z.string().nullable().optional(),
  teamName: z.string().nullable().optional(),
  createdAt: z.number(),
});
const CollectionItemSchema = z.object({
  id: z.string(),
  blob: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
const CreatedIdSchema = z.object({ id: z.string() });
export type CollectionRole = z.infer<typeof CollectionRoleSchema>;
export type DirectoryEntry = z.infer<typeof DirectoryEntrySchema>;
export type UserCollection = z.infer<typeof UserCollectionSchema>;
export type OfferedCollection = z.infer<typeof OfferedCollectionSchema>;
export type IncomingRequest = z.infer<typeof IncomingRequestSchema>;
export type CollectionMember = z.infer<typeof CollectionMemberSchema>;
export type CollectionItem = z.infer<typeof CollectionItemSchema>;

export const BackendCollections = {
  /** The org people directory (id + username + public key) for the member picker. */
  directory: () => invokeWithValidation('directory_list', z.array(DirectoryEntrySchema)),
  /** Collections I belong to, each with my sealed collection key. */
  mine: () => invokeWithValidation('collections_mine', z.array(UserCollectionSchema)),
  /** The Admin-group public key (member-readable) to escrow a new collection's metaKey to. */
  groupKey: () => invokeWithValidation('collections_group_key', AdminGroupKeySchema.nullable()),
  create: (
    nameEnc: string,
    protectedMetaKey: string,
    protectedItemsKey: string,
    escrow?: { metaKeyGroupEnc: string; groupEpoch: number } | null,
  ) =>
    invokeWithValidation('collection_create', CreatedIdSchema, {
      nameEnc,
      protectedMetaKey,
      protectedItemsKey,
      metaKeyGroupEnc: escrow?.metaKeyGroupEnc ?? null,
      groupEpoch: escrow?.groupEpoch ?? null,
    }),
  update: (id: string, nameEnc: string) =>
    invokeWithValidation('collection_update', z.null(), { id, nameEnc }),
  remove: (id: string) => invokeWithValidation('collection_delete', z.null(), { id }),
  members: (id: string) =>
    invokeWithValidation('collection_members', z.array(CollectionMemberSchema), { id }),
  addMember: (
    id: string,
    userId: string,
    role: CollectionRole,
    protectedMetaKey: string,
    protectedItemsKey: string,
  ) =>
    invokeWithValidation('collection_add_member', z.null(), {
      id,
      userId,
      role,
      protectedMetaKey,
      protectedItemsKey,
    }),
  setRole: (id: string, userId: string, role: CollectionRole) =>
    invokeWithValidation('collection_set_role', z.null(), { id, userId, role }),
  removeMember: (id: string, userId: string) =>
    invokeWithValidation('collection_remove_member', z.null(), { id, userId }),
  /** A collection's item blobs (opaque; the caller decrypts with the collection key). */
  items: (id: string) =>
    invokeWithValidation('collection_items', z.array(CollectionItemSchema), { id }),
  createItem: (id: string, blob: string) =>
    invokeWithValidation('collection_item_create', CollectionItemSchema, { id, blob }),
  updateItem: (id: string, itemId: string, blob: string) =>
    invokeWithValidation('collection_item_update', z.null(), { id, itemId, blob }),
  deleteItem: (id: string, itemId: string) =>
    invokeWithValidation('collection_item_delete', z.null(), { id, itemId }),
  /** Set (or clear, with null) the collection Board blob (itemsKey-encrypted; editor+). */
  setBoard: (id: string, boardEnc: string | null) =>
    invokeWithValidation('collection_set_board', z.null(), { id, boardEnc }),
  /** Collections offered to teams I'm in (opt-in discovery). */
  offered: () => invokeWithValidation('collections_offered', z.array(OfferedCollectionSchema)),
  /** Offer a collection to a team for discovery (owner). */
  setOffer: (id: string, teamId: string, discoveryLabel: string) =>
    invokeWithValidation('collection_set_offer', z.null(), { id, teamId, discoveryLabel }),
  /** Stop offering a collection (owner). */
  clearOffer: (id: string) => invokeWithValidation('collection_clear_offer', z.null(), { id }),
  /** Request access to a collection offered to one of my teams. */
  requestAccess: (id: string) =>
    invokeWithValidation('collection_request_access', z.null(), { id }),
  /** Access requests I can grant (I own/edit the collection) — the inbox. */
  incomingRequests: () =>
    invokeWithValidation('collections_requests', z.array(IncomingRequestSchema)),
  /** Clear a pending request (after granting, or to dismiss). */
  resolveRequest: (id: string, userId: string) =>
    invokeWithValidation('collection_resolve_request', z.null(), { id, userId }),
} as const;

// Per-user library tree (ADR 0016 view hierarchy): an opaque, client-encrypted
// blob (folders + collection placement). The server stores/returns it verbatim.
export const BackendLibrary = {
  get: () => invokeWithValidation('library_get', z.object({ blob: z.string().nullable() })),
  set: (blob: string) => invokeWithValidation('library_set', z.null(), { blob }),
} as const;

// The account's layouts, sealed client-side (ADR 0027). A second route rather than a shape
// for `get_layouts`: that one answers with text the server read from a file, and here it
// cannot, because it cannot decrypt. `updatedAt` is when the row was last written — by this
// machine or another one on the same account.
export const BackendUserLayouts = {
  get: () =>
    invokeWithValidation(
      'user_layouts_get',
      z.object({ blob: z.string().nullable(), updatedAt: z.number().nullable() }),
    ),
  set: (blob: string) => invokeWithValidation('user_layouts_set', z.null(), { blob }),
} as const;

/** A collection in a local vault (ADR 0018) — no members, no roles, no sharing. */
/**
 * A vocabulary entry on the wire: a bare word, or a word with what was chosen for it.
 *
 * ONE SCHEMA, because Zod STRIPS what it does not declare. Two inline copies of this union
 * carried the colour and not the description, so a description reached the server, was
 * stored, came back — and was removed on the way into the page, in silence. The shape it
 * mirrors is `VocabEntry` in `store/labelsFormat.ts`.
 */
const VocabEntrySchema = z.union([
  z.string(),
  z.object({
    label: z.string(),
    color: z.string().optional(),
    description: z.string().optional(),
  }),
]);

const LocalCollectionSchema = z.object({
  id: z.string(),
  name: z.string(),
  color: z.string().nullable().optional(),
  createdAt: z.number(),
  folders: z
    .array(z.object({ name: z.string(), color: z.string().nullable().optional() }))
    .default([]),
  hc: z.boolean().nullable().optional(),
  // The vocabulary this collection declares (ADR 0016's sealed header). A word is bare
  // when nobody coloured it, an object when somebody did.
  labels: z.array(VocabEntrySchema).default([]),
  hasBoard: z.boolean().default(false),
});
export type LocalCollection = z.infer<typeof LocalCollectionSchema>;

/** A machine in a local collection: credential-free, like every other read path. */
/** What a reveal answers with: only the fields the stored method has. */
const RevealedSecretSchema = z.object({
  password: z.string().optional(),
  key: z.string().optional(),
  keyPath: z.string().optional(),
  passphrase: z.string().nullable().optional(),
});

const LocalMachineSchema = ConnectionInfoSchema.extend({
  collectionId: z.string(),
  hc: z.boolean().nullable().optional(),
});
export type LocalMachine = z.infer<typeof LocalMachineSchema>;

/**
 * A local vault's collections, machines and boards (ADR 0018).
 *
 * The mirror image of `BackendCollections`: same storage and same blob format, but
 * rite-core decrypts with the master key and answers in plaintext, so nothing here
 * carries credentials and no key ever reaches this process. The zero-knowledge
 * endpoints are the other ones — there the client holds the keys.
 */
/**
 * The instance vocabulary: the label words declared above the collections.
 *
 * ONE PAIR, TWO SUPPORTS, chosen by the server because the key is on its side. On an
 * instance it is a plaintext row every member reads; on a local vault it is a document
 * sealed under the master key, because the only reader there is the owner. A local vault
 * HAS this scope — it is an instance of Rite with collections under it, so a word declared
 * once does not have to be redeclared in each one.
 *
 * Reading is open to whoever got this far; writing goes through `/api/admin`, where the
 * role check lives and which a local vault passes by construction (ADR 0009, ADR 0018).
 */
export const BackendLabels = {
  get: () =>
    invokeWithValidation(
      'labels_get',
      z.object({
        // A word is a bare string when nobody chose a colour for it, and an object when
        // somebody did. Both shapes, because a list written before colours existed holds
        // strings and must keep working — `acceptedVocab` normalises what comes back.
        labels: z.array(VocabEntrySchema),
        /**
         * Which support answered. `locked` is a vault that is shut — a write is refused
         * and the screen says so; `none` is no vault at all, and the screen is absent.
         * The default is `none`: an older server that does not report one has no
         * vocabulary this client can write, and drawing an editor over that was the
         * defect this field exists for.
         */
        support: z.enum(['instance', 'vault', 'locked', 'none']).default('none'),
      }),
      {},
    ),
  set: (labels: VocabEntry[]) => invokeWithValidation('labels_set', z.null(), { labels }),
};

export const BackendLocal = {
  collections: () => invokeWithValidation('local_collections', z.array(LocalCollectionSchema), {}),
  createCollection: (name: string, color?: string | null) =>
    invokeWithValidation('local_create_collection', LocalCollectionSchema, { name, color }),
  updateCollection: (args: {
    id: string;
    name: string;
    color?: string | null;
    folders?: { name: string; color: string | null }[];
    hc?: boolean | null;
    /** Absent keeps what is stored; a list replaces it. Two shapes — see `formatVocab`. */
    labels?: VocabEntry[];
  }) => invokeWithValidation('local_update_collection', z.object({ ok: z.boolean() }), args),
  deleteCollection: (id: string) =>
    invokeWithValidation('local_delete_collection', z.object({ ok: z.boolean() }), { id }),

  machines: (collectionId: string) =>
    invokeWithValidation('local_machines', z.array(LocalMachineSchema), { collectionId }),
  /**
   * One machine's stored secret (ADR 0024 §5). Refused with 403 when this vault is set to
   * keep its secrets unreadable — the one context where that is a refusal and not a
   * convention, because the key lives in the process being asked.
   */
  machineSecret: (collectionId: string, item: string) =>
    invokeWithValidation('local_machine_secret', RevealedSecretSchema, { collectionId, item }),
  createMachine: (collectionId: string, record: unknown) =>
    invokeWithValidation('local_create_machine', z.object({ id: z.string() }), {
      collectionId,
      record,
    }),
  updateMachine: (collectionId: string, itemId: string, record: unknown) =>
    invokeWithValidation('local_update_machine', z.object({ ok: z.boolean() }), {
      collectionId,
      itemId,
      record,
    }),
  deleteMachine: (collectionId: string, itemId: string) =>
    invokeWithValidation('local_delete_machine', z.object({ ok: z.boolean() }), {
      collectionId,
      itemId,
    }),

  board: (collectionId: string) =>
    invokeWithValidation('local_board', z.array(z.unknown()), { collectionId }),
  setBoard: (collectionId: string, cards: unknown[]) =>
    invokeWithValidation('local_set_board', z.object({ ok: z.boolean() }), {
      collectionId,
      cards,
    }),
} as const;

export const Backend = {
  Auth: BackendAuth,
  Settings: BackendSettings,
  Layouts: BackendLayouts,
  Marks: BackendMarks,
  UserMarks: BackendUserMarks,
  Snippets: BackendSnippets,
  UserSnippets: BackendUserSnippets,
  Labels: BackendLabels,
  Connections: BackendConnections,
  Terminal: BackendTerminal,
  Ssh: BackendSsh,
  Server: BackendServer,
  Admin: BackendAdmin,
  Context: BackendContext,
  Teams: BackendTeams,
  Vault: BackendVault,
  Collections: BackendCollections,
  Library: BackendLibrary,
  UserLayouts: BackendUserLayouts,
  Local: BackendLocal,
} as const;

// Export types for external use
export type UnlockResponse = z.infer<typeof UnlockResponseSchema>;
export type ConnectionInfo = z.infer<typeof ConnectionInfoSchema>;
export type PasswordStrength = z.infer<typeof PasswordStrengthSchema>;
export type SshConfigEntry = z.infer<typeof SshConfigEntrySchema>;
