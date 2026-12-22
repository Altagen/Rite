/**
 * Maps Backend command names to rite-server HTTP calls.
 *
 * Each route shapes its response to match exactly what the corresponding Backend
 * command returns, so the Zod schemas in `utils/backend.ts` validate identically
 * whether the app runs over Backend or over HTTP. Commands rite-server does not
 * expose yet throw a clear error. Used only by the HTTP transport.
 */

import { bearerToken } from './session';
import { RiteHttpError, kindFor, notifyUnauthorized } from './httpError';

type Args = Record<string, unknown>;
type Route = (args: Args) => Promise<unknown>;

async function json<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  // Session token (server mode) or the loopback launch token (desktop shell).
  const token = bearerToken();
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  let res: Response;
  try {
    res = await fetch(path, { ...init, headers });
  } catch {
    // Network failure — the server couldn't be reached at all.
    throw new RiteHttpError(`can't reach the server (${path})`, 0, 'unreachable');
  }
  if (!res.ok) {
    let detail = res.statusText;
    let body: unknown;
    try {
      body = await res.json();
      detail = (body as { error?: string }).error ?? detail;
    } catch {
      // response had no JSON body
    }
    // A mid-session 401 means the token was revoked/expired → global sign-out + notice.
    if (res.status === 401) notifyUnauthorized();
    throw new RiteHttpError(
      `rite-server ${path} failed: ${detail}`,
      res.status,
      kindFor(res.status),
      body,
    );
  }
  if (res.status === 204) return null as T;
  return res.json() as Promise<T>;
}

const post = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

const routes: Record<string, Route> = {
  is_first_run: () => json('/api/auth/first-run'),
  is_locked: () => json('/api/auth/locked'),
  unlock: (a) => json('/api/auth/unlock', post({ password: a.password })),
  setup_master_password: (a) => json('/api/auth/setup', post({ password: a.password })),
  change_master_password: async (a) => {
    await json('/api/auth/change-master-password', post({ old: a.old, new: a.new }));
    return null;
  },
  lock: () => json('/api/auth/lock', { method: 'POST' }),
  reset_database: () => json('/api/auth/reset', { method: 'POST' }),
  validate_password: (a) => json('/api/auth/validate-password', post({ password: a.password })),

  get_all_settings: () => json('/api/settings'),
  get_setting: (a) => json(`/api/settings/${encodeURIComponent(String(a.key))}`),
  set_setting: async (a) => {
    await json(`/api/settings/${encodeURIComponent(String(a.key))}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ value: a.value }),
    });
    return null;
  },

  get_marks: () => json('/api/marks'),
  set_marks: async (a) => {
    await json('/api/marks', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ value: a.text }),
    });
    return null;
  },
  user_marks_get: () => json('/api/user/marks'),
  user_marks_set: async (a) => {
    await json('/api/user/marks', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ blob: a.blob }),
    });
    return null;
  },

  get_snippets: () => json('/api/snippets'),
  set_snippets: async (a) => {
    await json('/api/snippets', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ value: a.text }),
    });
    return null;
  },
  user_snippets_get: () => json('/api/user/snippets'),
  user_snippets_set: async (a) => {
    await json('/api/user/snippets', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ blob: a.blob }),
    });
    return null;
  },

  get_layouts: () => json('/api/layouts'),
  set_layouts: async (a) => {
    await json('/api/layouts', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ value: a.text }),
    });
    return null;
  },

  get_all_connections: () => json('/api/connections'),
  create_connection: (a) => json('/api/connections', post(a.input)),
  update_connection: (a) => {
    const input = a.input as { id: string };
    return json(`/api/connections/${encodeURIComponent(input.id)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(a.input),
    });
  },
  delete_connection: async (a) => {
    await json(`/api/connections/${encodeURIComponent(String(a.id))}`, { method: 'DELETE' });
    return null;
  },

  list_agent_identities: () => json('/api/ssh/agent-identities'),
  get_default_ssh_config_path: () => json('/api/ssh-config/default-path'),
  parse_ssh_config: (a) => json('/api/ssh-config/parse', post({ configPath: a.configPath })),

  server_mode: () => json('/api/server/mode'),
  server_capabilities: () => json('/api/capabilities'),
  server_prelogin: (a) => json('/api/server/prelogin', post({ username: a.username })),
  server_login: (a) =>
    json('/api/server/login', post({ username: a.username, authHash: a.authHash })),
  server_bootstrap: (a) =>
    json(
      '/api/server/bootstrap',
      post({
        username: a.username,
        salt: a.salt,
        params: a.params,
        authHash: a.authHash,
        masterSalt: a.masterSalt,
        protectedUserKey: a.protectedUserKey,
        publicKey: a.publicKey,
        protectedPrivateKey: a.protectedPrivateKey,
      }),
    ),
  server_register: (a) =>
    json(
      '/api/server/register',
      post({
        username: a.username,
        salt: a.salt,
        params: a.params,
        authHash: a.authHash,
        masterSalt: a.masterSalt,
        protectedUserKey: a.protectedUserKey,
        publicKey: a.publicKey,
        protectedPrivateKey: a.protectedPrivateKey,
        ...(a.token ? { token: a.token } : {}),
      }),
    ),
  server_logout: async () => {
    await json('/api/server/logout', { method: 'POST' });
    return null;
  },
  server_me: () => json('/api/server/me'),
  server_change_password: async (a) => {
    await json('/api/server/change-password', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        salt: a.salt,
        params: a.params,
        authHash: a.authHash,
        masterSalt: a.masterSalt,
        protectedUserKey: a.protectedUserKey,
        publicKey: a.publicKey,
        protectedPrivateKey: a.protectedPrivateKey,
      }),
    });
    return null;
  },
  // On-demand active health-check. Governance responses (403 off/restricted, 429 rate-limited)
  // surface as typed RiteHttpErrors for the caller to degrade on; success returns the verdicts.
  server_probe_health: (a) => json('/api/healthcheck/probe', post({ targets: a.targets })),

  context_get: () => json('/api/context'),
  context_add_server: (a) => json('/api/context/servers', post({ url: a.url, label: a.label })),
  context_update_server: (a) =>
    json(`/api/context/servers/${encodeURIComponent(String(a.id))}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: a.url, label: a.label }),
    }),
  context_remove_server: async (a) => {
    await json(`/api/context/servers/${encodeURIComponent(String(a.id))}`, { method: 'DELETE' });
    return null;
  },
  context_set_active: async (a) => {
    await json('/api/context/active', post({ server: a.server }));
    return null;
  },
  context_probe: (a) => json('/api/context/probe', post({ url: a.url })),
  context_set_server_icon: async (a) => {
    await json(
      `/api/context/servers/${encodeURIComponent(String(a.id))}/icon`,
      post({ icon: a.icon }),
    );
    return null;
  },
  context_pin_server: async (a) => {
    await json(
      `/api/context/servers/${encodeURIComponent(String(a.id))}/pin`,
      post({ fingerprint: a.fingerprint }),
    );
    return null;
  },
  context_vault_unlock: async (a) => {
    await json(
      '/api/context/vault/unlock',
      post({ userKey: a.userKey, autoLockSecs: a.autoLockSecs }),
    );
    return null;
  },
  context_vault_status: () => json('/api/context/vault/status'),
  context_vault_lock: async () => {
    await json('/api/context/vault/lock', { method: 'POST' });
    return null;
  },

  admin_list_users: () => json('/api/admin/users'),
  admin_create_user: (a) =>
    json(
      '/api/admin/users',
      post({
        username: a.username,
        salt: a.salt,
        params: a.params,
        authHash: a.authHash,
        role: a.role,
        masterSalt: a.masterSalt,
        protectedUserKey: a.protectedUserKey,
        publicKey: a.publicKey,
        protectedPrivateKey: a.protectedPrivateKey,
      }),
    ),
  admin_set_status: async (a) => {
    await json(`/api/admin/users/${encodeURIComponent(String(a.id))}/status`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: a.status }),
    });
    return null;
  },
  admin_set_role: async (a) => {
    await json(`/api/admin/users/${encodeURIComponent(String(a.id))}/role`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role: a.role }),
    });
    return null;
  },
  admin_reset_user: async (a) => {
    await json(`/api/admin/users/${encodeURIComponent(String(a.id))}/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        salt: a.salt,
        params: a.params,
        authHash: a.authHash,
        masterSalt: a.masterSalt,
        protectedUserKey: a.protectedUserKey,
        publicKey: a.publicKey,
        protectedPrivateKey: a.protectedPrivateKey,
      }),
    });
    return null;
  },
  admin_delete_user: async (a) => {
    await json(`/api/admin/users/${encodeURIComponent(String(a.id))}`, { method: 'DELETE' });
    return null;
  },
  admin_set_instance: async (a) => {
    await json('/api/admin/instance', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: a.name }),
    });
    return null;
  },
  admin_set_session_persistence: async (a) => {
    await json('/api/admin/session-persistence', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: a.enabled }),
    });
    return null;
  },
  admin_set_default_shell: async (a) => {
    await json('/api/admin/default-shell', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ shell: a.shell }),
    });
    return null;
  },
  admin_set_shell_choice: async (a) => {
    await json('/api/admin/shell-choice', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: a.enabled }),
    });
    return null;
  },
  admin_set_host_key_mode: async (a) => {
    await json('/api/admin/host-key-mode', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: a.mode }),
    });
    return null;
  },
  admin_set_secret_storage: async (a) => {
    await json('/api/admin/secret-storage', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: a.enabled }),
    });
    return null;
  },
  admin_set_secret_reveal: async (a) => {
    await json('/api/admin/secret-reveal', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: a.enabled }),
    });
    return null;
  },
  admin_set_instance_shell: async (a) => {
    await json('/api/admin/instance-shell', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: a.enabled }),
    });
    return null;
  },
  admin_set_instance_preconnect: async (a) => {
    await json('/api/admin/instance-preconnect', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: a.enabled }),
    });
    return null;
  },
  admin_set_quick_ssh: async (a) => {
    await json('/api/admin/quick-ssh', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: a.enabled }),
    });
    return null;
  },
  admin_set_open_registration: async (a) => {
    await json('/api/admin/registration', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: a.enabled }),
    });
    return null;
  },
  admin_set_allow_invitations: async (a) => {
    await json('/api/admin/invitations', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: a.enabled }),
    });
    return null;
  },
  admin_set_confirm_role_change: async (a) => {
    await json('/api/admin/confirm-role-change', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: a.enabled }),
    });
    return null;
  },
  admin_list_enrollment_tokens: () => json('/api/admin/enrollment-tokens'),
  admin_create_enrollment_token: (a) =>
    json(
      '/api/admin/enrollment-tokens',
      post({ role: a.role, teams: a.teams, expiresInSecs: a.expiresInSecs }),
    ),
  admin_revoke_enrollment_token: async (a) => {
    await json(`/api/admin/enrollment-tokens/${encodeURIComponent(String(a.id))}`, {
      method: 'DELETE',
    });
    return null;
  },
  admin_set_healthcheck: async (a) => {
    await json('/api/admin/healthcheck', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(a),
    });
    return null;
  },
  admin_set_dashboard_policy: async (a) => {
    await json('/api/admin/dashboard-policy', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(a),
    });
    return null;
  },
  admin_set_agent_policy: async (a) => {
    await json('/api/admin/agent-policy', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(a),
    });
    return null;
  },
  admin_set_layouts_policy: async (a) => {
    await json('/api/admin/layouts-policy', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(a),
    });
    return null;
  },
  admin_set_collection_policy: async (a) => {
    await json('/api/admin/collection-policy', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(a),
    });
    return null;
  },

  // Teams / RBAC (product-model) — keyless rosters (ADR 0016).
  admin_list_teams: (a) => {
    const q = new URLSearchParams();
    if (a?.query) q.set('q', String(a.query));
    if (a?.limit !== undefined) q.set('limit', String(a.limit));
    if (a?.offset !== undefined) q.set('offset', String(a.offset));
    const qs = q.toString();
    return json(`/api/admin/teams${qs ? `?${qs}` : ''}`);
  },
  admin_create_team: (a) => json('/api/admin/teams', post({ name: a.name })),
  admin_delete_team: async (a) => {
    await json(`/api/admin/teams/${encodeURIComponent(String(a.id))}`, { method: 'DELETE' });
    return null;
  },

  // Collections governance (admin).
  admin_list_collections: () => json('/api/admin/collections'),
  admin_collection_members: (a) =>
    json(`/api/admin/collections/${encodeURIComponent(String(a.id))}/members`),
  admin_remove_collection_member: async (a) => {
    await json(
      `/api/admin/collections/${encodeURIComponent(String(a.id))}/members/${encodeURIComponent(String(a.userId))}`,
      { method: 'DELETE' },
    );
    return null;
  },
  admin_delete_collection: async (a) => {
    await json(`/api/admin/collections/${encodeURIComponent(String(a.id))}`, { method: 'DELETE' });
    return null;
  },

  // Admin-group escrow (ADR 0016 split-key).
  admin_group_key: () => json('/api/admin/group-key'),
  admin_group_grant: async () => {
    // 404 = this admin holds no grant yet → surface as null, not an error.
    try {
      return await json('/api/admin/group-grant');
    } catch {
      return null;
    }
  },
  admin_list_admins: () => json('/api/admin/admins'),
  admin_set_group_key: async (a) => {
    await json(
      '/api/admin/group-key',
      post({ epoch: a.epoch, publicKey: a.publicKey, grants: a.grants }),
    );
    return null;
  },
  admin_grant_admin: async (a) => {
    await json(
      '/api/admin/group-grant',
      post({ userId: a.userId, protectedPrivateKey: a.protectedPrivateKey }),
    );
    return null;
  },
  admin_set_escrow: async (a) => {
    await json(`/api/admin/collections/${encodeURIComponent(String(a.id))}/escrow`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ metaKeyGroupEnc: a.metaKeyGroupEnc, groupEpoch: a.groupEpoch }),
    });
    return null;
  },
  admin_add_collection_member: async (a) => {
    await json(`/api/admin/collections/${encodeURIComponent(String(a.id))}/members`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId: a.userId, protectedMetaKey: a.protectedMetaKey }),
    });
    return null;
  },

  teams_mine: () => json('/api/teams'),
  team_members: (a) => json(`/api/teams/${encodeURIComponent(String(a.id))}/members`),
  team_add_member: async (a) => {
    await json(
      `/api/teams/${encodeURIComponent(String(a.id))}/members`,
      post({ userId: a.userId, role: a.role }),
    );
    return null;
  },
  team_remove_member: async (a) => {
    await json(
      `/api/teams/${encodeURIComponent(String(a.id))}/members/${encodeURIComponent(String(a.userId))}`,
      { method: 'DELETE' },
    );
    return null;
  },
  vault_conn_list: () => json('/api/vault/connections'),
  vault_conn_create: (a) => json('/api/vault/connections', post({ blob: a.blob })),
  vault_conn_update: async (a) => {
    await json(`/api/vault/connections/${encodeURIComponent(String(a.id))}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ blob: a.blob }),
    });
    return null;
  },
  vault_conn_delete: async (a) => {
    await json(`/api/vault/connections/${encodeURIComponent(String(a.id))}`, { method: 'DELETE' });
    return null;
  },

  // Collections — the unified sharing primitive (ADR 0016). Names/items are opaque
  // blobs; the browser seals/unwraps the collection key and encrypts client-side.
  directory_list: () => json('/api/directory'),
  collections_mine: () => json('/api/collections'),
  collections_group_key: () => json('/api/collections/group-key'),
  collection_create: (a) =>
    json(
      '/api/collections',
      post({
        nameEnc: a.nameEnc,
        protectedMetaKey: a.protectedMetaKey,
        protectedItemsKey: a.protectedItemsKey,
        metaKeyGroupEnc: a.metaKeyGroupEnc ?? null,
        groupEpoch: a.groupEpoch ?? null,
      }),
    ),
  collection_update: async (a) => {
    await json(`/api/collections/${encodeURIComponent(String(a.id))}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nameEnc: a.nameEnc }),
    });
    return null;
  },
  collection_delete: async (a) => {
    await json(`/api/collections/${encodeURIComponent(String(a.id))}`, { method: 'DELETE' });
    return null;
  },
  collection_members: (a) => json(`/api/collections/${encodeURIComponent(String(a.id))}/members`),
  collection_add_member: async (a) => {
    await json(
      `/api/collections/${encodeURIComponent(String(a.id))}/members`,
      post({
        userId: a.userId,
        role: a.role,
        protectedMetaKey: a.protectedMetaKey,
        protectedItemsKey: a.protectedItemsKey,
      }),
    );
    return null;
  },
  collection_set_role: async (a) => {
    await json(
      `/api/collections/${encodeURIComponent(String(a.id))}/members/${encodeURIComponent(String(a.userId))}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ role: a.role }),
      },
    );
    return null;
  },
  collection_remove_member: async (a) => {
    await json(
      `/api/collections/${encodeURIComponent(String(a.id))}/members/${encodeURIComponent(String(a.userId))}`,
      { method: 'DELETE' },
    );
    return null;
  },
  collection_items: (a) => json(`/api/collections/${encodeURIComponent(String(a.id))}/items`),
  collection_item_create: (a) =>
    json(`/api/collections/${encodeURIComponent(String(a.id))}/items`, post({ blob: a.blob })),
  collection_item_update: async (a) => {
    await json(
      `/api/collections/${encodeURIComponent(String(a.id))}/items/${encodeURIComponent(String(a.itemId))}`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ blob: a.blob }),
      },
    );
    return null;
  },
  collection_item_delete: async (a) => {
    await json(
      `/api/collections/${encodeURIComponent(String(a.id))}/items/${encodeURIComponent(String(a.itemId))}`,
      { method: 'DELETE' },
    );
    return null;
  },
  collection_set_board: async (a) => {
    await json(`/api/collections/${encodeURIComponent(String(a.id))}/board`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ boardEnc: a.boardEnc ?? null }),
    });
    return null;
  },
  // Offer-to-team discovery (ADR 0016).
  collections_offered: () => json('/api/collections/offered'),
  collection_set_offer: async (a) => {
    await json(`/api/collections/${encodeURIComponent(String(a.id))}/offer`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ teamId: a.teamId, discoveryLabel: a.discoveryLabel }),
    });
    return null;
  },
  collection_clear_offer: async (a) => {
    await json(`/api/collections/${encodeURIComponent(String(a.id))}/offer`, { method: 'DELETE' });
    return null;
  },
  collection_request_access: async (a) => {
    await json(`/api/collections/${encodeURIComponent(String(a.id))}/request`, { method: 'POST' });
    return null;
  },
  collections_requests: () => json('/api/collections/requests'),
  collection_resolve_request: async (a) => {
    await json(`/api/collections/${encodeURIComponent(String(a.id))}/request`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId: a.userId }),
    });
    return null;
  },

  // The account's layouts (ADR 0027): the same opaque-blob shape as the library.
  user_layouts_get: () => json('/api/user/layouts'),
  user_layouts_set: async (a) => {
    await json('/api/user/layouts', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ blob: a.blob }),
    });
    return null;
  },

  // Per-user library tree (ADR 0016): opaque client-encrypted blob.
  library_get: () => json('/api/user/library'),
  library_set: async (a) => {
    await json('/api/user/library', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ blob: a.blob }),
    });
    return null;
  },

  // Trust names the key the dialog showed. A 409 means another key is on hold now: what
  // comes back is that key, to show instead, and nothing was trusted.
  accept_host_key: async (a) => {
    try {
      await json(
        '/api/ssh/host-key/accept',
        post({ host: a.host, port: a.port, fingerprint: a.fingerprint }),
      );
      return null;
    } catch (e) {
      if (e instanceof RiteHttpError && e.status === 409) {
        const b = e.body as { keyType?: string; fingerprint?: string } | undefined;
        if (b?.fingerprint) return { keyType: b.keyType ?? '', fingerprint: b.fingerprint };
      }
      throw e;
    }
  },
  reject_host_key: async (a) => {
    await json('/api/ssh/host-key/reject', post({ host: a.host, port: a.port }));
    return null;
  },

  // The hosts this member trusts, and forgetting one (ADR 0021, addendum). Both are
  // scoped to the caller's session server-side; nothing here names an owner, because
  // naming one would be a client asking to read somebody else's trust.
  list_host_keys: () => json('/api/ssh/host-keys'),
  forget_host_key: async (a) => {
    await json('/api/ssh/host-keys', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ host: a.host, port: a.port }),
    });
    return null;
  },
  kbd_interactive_respond: (a) =>
    json(
      '/api/ssh/kbd-interactive/respond',
      post({ challengeId: a.challengeId, responses: a.responses }),
    ),

  quick_ssh_connect: async (a) =>
    (
      await json<{ sessionId: string }>(
        '/api/terminal/quick-ssh',
        post({
          host: a.host,
          port: a.port,
          username: a.username,
          authMethod: a.authMethod,
          jumps: a.jumps ?? [],
          collectionId: a.collectionId,
          itemId: a.itemId,
          command: a.command,
          acceptAnyHostKey: a.acceptAnyHostKey,
        }),
      )
    ).sessionId,

  get_installed_shells: (a) => json('/api/shells', post({ shells: a.shells })),

  list_sessions: () => json('/api/terminal'),

  connect_terminal: async (a) =>
    (
      await json<{ sessionId: string }>(
        '/api/terminal/ssh',
        post({
          connectionId: a.connectionId,
          sessionSecret: a.sessionSecret,
          command: a.command,
        }),
      )
    ).sessionId,

  connect_local_terminal: async (a) =>
    (
      await json<{ sessionId: string }>(
        '/api/terminal/local',
        post({ shell: a.shell, inheritCwdFrom: a.inheritCwdFrom, cwd: a.cwd }),
      )
    ).sessionId,

  connect_local_program: async (a) =>
    (
      await json<{ sessionId: string }>(
        '/api/terminal/local',
        // `cwd` is where a NEW conversation starts; a resumed one names none and the
        // tool reopens wherever it was.
        post({ argv: a.argv, cwd: a.cwd }),
      )
    ).sessionId,

  run_preconnect: async (a) =>
    (await json<{ sessionId: string }>('/api/terminal/preconnect', post({ command: a.command })))
      .sessionId,

  agent_probe_local: (a) => json('/api/agents/probe-local', post({ command: a.command })),

  agent_manage_local: (a) => json('/api/agents/manage-local', post({ command: a.command })),

  labels_get: () => json('/api/labels'),
  labels_set: (a) =>
    json('/api/admin/labels', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ labels: a.labels }),
    }),

  agent_manage: (a) =>
    json(
      '/api/agents/manage',
      post({
        connectionId: a.connectionId,
        command: a.command,
        sessionSecret: a.sessionSecret,
      }),
    ),
  agent_manage_quick: (a) =>
    json(
      '/api/agents/manage-quick',
      post({
        host: a.host,
        port: a.port,
        username: a.username,
        authMethod: a.authMethod,
        jumps: a.jumps,
        command: a.command,
        collectionId: a.collectionId,
        itemId: a.itemId,
      }),
    ),

  agent_probe: (a) =>
    json(
      '/api/agents/probe',
      post({
        connectionId: a.connectionId,
        command: a.command,
        sessionSecret: a.sessionSecret,
      }),
    ),
  agent_probe_quick: (a) =>
    json(
      '/api/agents/probe-quick',
      post({
        host: a.host,
        port: a.port,
        username: a.username,
        authMethod: a.authMethod,
        jumps: a.jumps,
        command: a.command,
        collectionId: a.collectionId,
        itemId: a.itemId,
      }),
    ),
  machine_exec: (a) =>
    json(
      '/api/terminal/exec',
      post({
        connectionId: a.connectionId,
        command: a.command,
        sessionSecret: a.sessionSecret,
      }),
    ),
  machine_exec_quick: (a) =>
    json(
      '/api/terminal/exec-quick',
      post({
        host: a.host,
        port: a.port,
        username: a.username,
        authMethod: a.authMethod,
        jumps: a.jumps ?? [],
        command: a.command,
        collectionId: a.collectionId,
        itemId: a.itemId,
      }),
    ),

  start_forward: (a) =>
    json(
      '/api/forwards',
      post({
        connectionId: a.connectionId,
        bindHost: a.bindHost,
        localPort: a.localPort,
        remoteHost: a.remoteHost,
        remotePort: a.remotePort,
        sessionSecret: a.sessionSecret,
      }),
    ),
  // Local-vault collections (ADR 0018). Plaintext over loopback: rite-core holds
  // the master key and decrypts, so these never carry credentials or key material.
  local_collections: () => json('/api/local/collections'),
  local_create_collection: (a) =>
    json('/api/local/collections', post({ name: a.name, color: a.color ?? null })),
  local_update_collection: (a) =>
    json(`/api/local/collections/${a.id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: a.name,
        color: a.color ?? null,
        folders: a.folders,
        hc: a.hc,
        labels: a.labels,
      }),
    }),
  local_delete_collection: async (a) =>
    json(`/api/local/collections/${a.id}`, { method: 'DELETE' }),

  local_machines: (a) => json(`/api/local/collections/${a.collectionId}/machines`),
  local_machine_secret: async (a) =>
    json(`/api/local/collections/${a.collectionId}/machines/${a.item}/secret`),
  local_create_machine: (a) =>
    json(`/api/local/collections/${a.collectionId}/machines`, post(a.record)),
  local_update_machine: (a) =>
    json(`/api/local/collections/${a.collectionId}/machines/${a.itemId}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(a.record),
    }),
  local_delete_machine: async (a) =>
    json(`/api/local/collections/${a.collectionId}/machines/${a.itemId}`, { method: 'DELETE' }),

  local_board: (a) => json(`/api/local/collections/${a.collectionId}/board`),
  local_set_board: (a) =>
    json(`/api/local/collections/${a.collectionId}/board`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(a.cards),
    }),

  start_quick_forward: (a) =>
    json(
      '/api/forwards/quick',
      post({
        connectionId: a.connectionId,
        host: a.host,
        port: a.port,
        username: a.username,
        authMethod: a.authMethod,
        jumps: a.jumps ?? [],
        bindHost: a.bindHost,
        localPort: a.localPort,
        remoteHost: a.remoteHost,
        remotePort: a.remotePort,
        collectionId: a.collectionId,
        itemId: a.itemId,
      }),
    ),
  stop_forward: async (a) => {
    await json(`/api/forwards/${a.id}`, { method: 'DELETE' });
    return null;
  },
  list_forwards: () => json('/api/forwards'),

  send_terminal_input: async (a) => {
    await json(`/api/terminal/${a.sessionId}/input`, post({ data: a.data }));
    return null;
  },

  claim_session_output: async (a) =>
    (await json<{ data: string }>(`/api/terminal/${a.sessionId}/claim`, { method: 'POST' })).data,

  resize_terminal: async (a) => {
    await json(`/api/terminal/${a.sessionId}/resize`, post({ cols: a.cols, rows: a.rows }));
    return null;
  },

  disconnect_terminal: async (a) => {
    await json(`/api/terminal/${a.sessionId}`, { method: 'DELETE' });
    return null;
  },
};

export async function httpInvoke(command: string, args: Args): Promise<unknown> {
  const route = routes[command];
  if (!route) {
    throw new Error(`rite-server does not yet expose command '${command}'`);
  }
  return route(args);
}
