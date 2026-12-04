/**
 * The accounts/web connection source (ADR 0014 phase 2).
 *
 * Backs the shared `Workspace` when the active context is a shared server. Unlike
 * the local vault (the server decrypts), here the **browser** holds the keys and
 * does all crypto:
 *
 * - personal connections are sealed with the per-user `userKey` (ADR 0011),
 * - team-shared connections with each team key the user holds (ADR 0013),
 *
 * and the server only ever stores/returns opaque `v1.*` blobs. Opening a
 * connection decrypts the target in the browser and hands it to the server to
 * execute (`quick-ssh`) — the saved secret is never persisted server-side in the
 * clear. Editing is personal-only for now; team edits stay in the team panel.
 */

import { SftpApi } from '../utils/sftpApi';
import { useCallback, useRef, useState } from 'react';
import type { VocabEntry } from './labelsFormat';
import { Backend } from '../utils/backend';
import { useServerSession } from './serverSessionStore';
import {
  type AuthMethodInput,
  type ConnectionInfo,
  type ConnectionsSource,
  type CreateConnectionInput,
  type RevealedSecret,
  type UpdateConnectionInput,
} from './connectionsStore';
import { encryptString, decryptString } from '../utils/vaultCrypto';
import { getLastUsed, recordLastUsed } from '../utils/lastUsed';
import { keyIdentity } from '../utils/sshKeyFingerprint';
import { isNativeShell } from '../utils/nativeShell';
import { translate } from '../i18n/translate';
import { askSecret, type SecretKind } from '../utils/secretPrompt';
import {
  unwrapCollectionKeys,
  decryptCollectionField,
  encryptCollectionField,
  generateCollectionKeys,
  sealCollectionKey,
} from '../utils/collectionCrypto';
import type { CollectionRole, QuickEndpoint } from '../utils/backend';
import type { CollectionHeader, CollectionFolder } from '../utils/collectionHeader';
import { readCollectionHeader, writeCollectionHeader } from '../utils/collectionHeader';
import { type BoardCard, parseBoard } from '../utils/board';

/**
 * Synthetic id for the personal vault surfaced as a "Personal" collection (ADR 0016
 * "no loose machines": every machine lives in a collection; personal = your own).
 * It is NOT a real ADR 0016 collection — storage stays the per-user vault, so it
 * a 1-member collection". So there is no synthetic vault anymore: a real "Personal"
 * collection is auto-provisioned (marked in its encrypted header) and any legacy
 * per-user vault connections are migrated into it once, so Personal behaves exactly
 * like any other collection (folders, sharing, …).
 */
const PERSONAL_COLLECTION_NAME = 'Personal';
const PERSONAL_COLLECTION_COLOR = '#7c9cf5';

/** The connection fields sealed into a per-user, team or collection blob (browser-crypto). */
export interface StoredRecord {
  name: string;
  protocol: string;
  hostname: string;
  port: number;
  username: string;
  // The whole record is encrypted client-side before it leaves (ADR 0011), so a key
  // carried here (ADR 0024 §1) is ciphertext to the server like everything else. The
  // shared union, because this was one of four copies and they had drifted.
  authMethod: AuthMethodInput;
  color: string | null;
  icon: string | null;
  folder: string | null;
  notes: string | null;
  sshKeepAliveOverride: string | null;
  sshKeepAliveInterval: number | null;
  // Pre-connect hook: a local command run before SSH opens. Sealed inside the blob.
  preconnect?: string | null;
  // Jump host (ProxyJump): the id of another connection to reach this one through.
  jump?: string | null;
  // Saved port forwards. Sealed inside the blob (non-secret metadata).
  forwards?: import('./connectionsStore').PortForwardConfig[];
  /**
   * This key has a passphrase that Rite was told not to keep (ADR 0024 §4), so connecting
   * asks for it. A fact about the key, not a secret: it records what the member said when
   * they saved it, which beats guessing — a key with no passphrase must not prompt, and
   * parsing the key to find out would mean implementing the OpenSSH format in the page.
   */
  needsPassphrase?: boolean;
  needsPassword?: boolean;
  // Health-check opt-out (ADR 0017): false ⇒ never actively probe this machine.
  // Sealed inside the blob, so the opt-out is zero-knowledge like everything else.
  hc?: boolean | null;
  /**
   * The labels this machine carries.
   *
   * INSIDE THE BLOB, which is what makes a PUBLIC vocabulary safe: a word may be shared by
   * the whole instance while WHICH machine wears it is sealed to this collection's members
   * and unreadable by the server (`components/Labels.tsx` holds the three scopes).
   */
  labels?: string[];
}

/** A decrypted connection kept in RAM: its record plus, if shared, its scope. */
interface Entry {
  record: StoredRecord;
  collectionId?: string; // present ⇒ collection-shared (collection key, ADR 0016)
}

/** The unwrapped key + my role for a collection I can read (kept in RAM). */
interface CollectionCtx {
  key: Uint8Array;
  role: CollectionRole;
  // The collection's Board blob (opaque, itemsKey-encrypted), or null. Kept alongside
  // the key so the Board can be decrypted on demand without another round-trip.
  boardEnc: string | null;
}

function canWrite(role: CollectionRole): boolean {
  return role === 'owner' || role === 'editor';
}

function encryptRecord(key: Uint8Array, record: StoredRecord): Promise<string> {
  return encryptString(key, new TextEncoder().encode(JSON.stringify(record)));
}

async function decryptRecord(key: Uint8Array, blob: string): Promise<StoredRecord> {
  return JSON.parse(new TextDecoder().decode(await decryptString(key, blob))) as StoredRecord;
}

/**
 * Ensure the user's real "Personal" collection exists (ADR 0016: personal = a
 * 1-member collection) and drain any legacy per-user vault connections into it.
 * Returns the Personal collection id. Idempotent: once migrated the vault is empty,
 * and Personal is found by its header marker on later runs.
 */
async function ensurePersonalCollection(
  publicKey: Uint8Array,
  privateKey: Uint8Array,
  userKey: Uint8Array,
): Promise<string | null> {
  let personalId: string | null = null;
  let personalItemsKey: Uint8Array | null = null;
  const mine = await Backend.Collections.mine().catch(() => []);
  for (const col of mine) {
    try {
      const { metaKey, itemsKey } = await unwrapCollectionKeys(publicKey, privateKey, col);
      const header = await decryptCollectionField<CollectionHeader>(metaKey, col.nameEnc);
      if (header.personal) {
        personalId = col.id;
        personalItemsKey = itemsKey;
        break;
      }
    } catch {
      // undecryptable header — skip
    }
  }
  if (!personalId || !personalItemsKey) {
    const { metaKey, itemsKey } = generateCollectionKeys();
    const nameEnc = await encryptCollectionField(metaKey, {
      name: PERSONAL_COLLECTION_NAME,
      color: PERSONAL_COLLECTION_COLOR,
      personal: true,
      folders: [],
    });
    // Personal is a single-user private space — never escrow it to the Admin group.
    // Admins have no roster to govern there, and the name is the user's business.
    const created = await Backend.Collections.create(
      nameEnc,
      await sealCollectionKey(publicKey, metaKey),
      await sealCollectionKey(publicKey, itemsKey),
    );
    personalId = created.id;
    personalItemsKey = itemsKey;
  }
  // Migrate any legacy vault connections into Personal (re-encrypt with its key,
  // then delete from the vault). Delete only after a successful create → no loss.
  try {
    for (const b of await Backend.Vault.connections()) {
      try {
        const record = await decryptRecord(userKey, b.blob);
        await Backend.Collections.createItem(
          personalId,
          await encryptCollectionField(personalItemsKey, record),
        );
        await Backend.Vault.deleteConnection(b.id);
      } catch {
        // leave undecryptable/failed items in the vault rather than lose them
      }
    }
  } catch {
    // vault endpoint unavailable — nothing to migrate
  }
  return personalId;
}

async function toInfo(
  id: string,
  r: StoredRecord,
  createdAt: number,
  updatedAt: number,
  folder: string | null,
): Promise<ConnectionInfo> {
  // Which key, for a record that carries one (ADR 0028 §6). Read here rather than in the
  // form: the form never receives the key material, and a fingerprint is not secret.
  const identity = r.authMethod.type === 'vaultKey' ? await keyIdentity(r.authMethod.key) : null;
  return {
    id,
    name: r.name,
    protocol: r.protocol,
    hostname: r.hostname,
    port: r.port,
    username: r.username,
    authType: r.authMethod.type,
    keyPath: r.authMethod.type === 'publicKey' ? r.authMethod.keyPath : null,
    keyFingerprint: identity?.fingerprint ?? null,
    keyAlgorithm: identity?.algorithm ?? null,
    hasStoredPassphrase:
      (r.authMethod.type === 'publicKey' || r.authMethod.type === 'vaultKey') &&
      !!r.authMethod.passphrase,
    color: r.color,
    icon: r.icon,
    folder: folder ?? r.folder ?? null,
    notes: r.notes,
    sshKeepAliveOverride: r.sshKeepAliveOverride,
    sshKeepAliveInterval: r.sshKeepAliveInterval,
    preconnect: r.preconnect ?? null,
    jump: r.jump ?? null,
    forwards: r.forwards ?? [],
    hc: r.hc ?? null,
    labels: r.labels ?? [],
    createdAt,
    updatedAt,
    // Passive "last seen" is this user's own local record (ADR 0017) — never server-side.
    lastUsedAt: getLastUsed(id),
  };
}

function recordFromCreate(input: CreateConnectionInput): StoredRecord {
  return {
    name: input.name,
    protocol: input.protocol,
    hostname: input.hostname,
    port: input.port,
    username: input.username,
    authMethod: input.authMethod,
    color: input.color ?? null,
    icon: input.icon ?? null,
    folder: input.folder ?? null,
    notes: input.notes ?? null,
    sshKeepAliveOverride: input.sshKeepAliveOverride ?? null,
    sshKeepAliveInterval: input.sshKeepAliveInterval ?? null,
    preconnect: input.preconnect ?? null,
    jump: input.jump ?? null,
    forwards: input.forwards ?? [],
    hc: input.hc ?? null,
    labels: input.labels ?? [],
    needsPassphrase: input.needsPassphrase ?? false,
    needsPassword: input.needsPassword ?? false,
  };
}

/** Merge a partial update onto an existing record (undefined fields untouched). */
function applyUpdate(base: StoredRecord, input: UpdateConnectionInput): StoredRecord {
  const merged = { ...base };
  if (input.name !== undefined) merged.name = input.name;
  if (input.protocol !== undefined) merged.protocol = input.protocol;
  if (input.hostname !== undefined) merged.hostname = input.hostname;
  if (input.port !== undefined) merged.port = input.port;
  if (input.username !== undefined) merged.username = input.username;
  if (input.authMethod !== undefined) merged.authMethod = input.authMethod;
  if (input.color !== undefined) merged.color = input.color;
  if (input.icon !== undefined) merged.icon = input.icon;
  if (input.folder !== undefined) merged.folder = input.folder;
  if (input.notes !== undefined) merged.notes = input.notes;
  if (input.sshKeepAliveOverride !== undefined)
    merged.sshKeepAliveOverride = input.sshKeepAliveOverride;
  if (input.sshKeepAliveInterval !== undefined)
    merged.sshKeepAliveInterval = input.sshKeepAliveInterval;
  if (input.preconnect !== undefined) merged.preconnect = input.preconnect;
  if (input.jump !== undefined) merged.jump = input.jump;
  if (input.forwards !== undefined) merged.forwards = input.forwards;
  if (input.hc !== undefined) merged.hc = input.hc;
  // A list REPLACES rather than merges: a merge would have no way to say "take that one
  // off", which is half of what editing labels is.
  if (input.labels !== undefined) merged.labels = input.labels;
  if (input.needsPassphrase !== undefined) merged.needsPassphrase = input.needsPassphrase;
  if (input.needsPassword !== undefined) merged.needsPassword = input.needsPassword;
  // After `authMethod` above, so replacing the key and dropping its passphrase in one edit
  // does both. Here the client holds the whole record, so it can do this itself — the
  // local vault needs the core's help because there the key never leaves rite-core.
  if (input.forgetPassphrase && 'passphrase' in merged.authMethod) {
    const { passphrase: _dropped, ...rest } = merged.authMethod;
    merged.authMethod = rest as typeof merged.authMethod;
  }
  return merged;
}

/**
 * Secrets typed this session, keyed by kind and connection id.
 *
 * Asking once per OPERATION is not the promise the dialog makes: a machine dashboard
 * fires one request per card, so opening it asked four times. The dialog says "used for
 * this connection only", and this is that sentence — in memory, for the life of the page,
 * written nowhere. A reload asks again, which is the point.
 *
 * Keyed by kind as well as id because one machine can want both: a password now that
 * instances may forbid storing one, and a key passphrase as before.
 */
const answered = new Map<string, string>();
const answerKey = (kind: SecretKind, id: string) => `${kind}:${id}`;

/**
 * The record's auth method, with a passphrase if one is needed and not stored.
 *
 * Every client-execute path needs this, not just `connect`: the dashboard's cards run
 * `exec-quick` and a port forward runs `quick-forward`, and both failed on a machine whose
 * passphrase was not kept — the card said "The key is encrypted" and nothing asked. One
 * resolver, so a path added later cannot forget.
 *
 * Returns null when the person cancels, which callers must treat as "they said no" rather
 * than as a failure to report.
 */
async function authFor(
  id: string,
  record: StoredRecord,
  label: string,
): Promise<AuthMethodInput | null> {
  const auth = record.authMethod;

  // An SSH password the machine does not keep (ADR 0024 §4). Same shape as the passphrase
  // below, and it reaches every path for the same reason: this resolver is the only place
  // that builds the auth a request carries.
  if (auth.type === 'password' && record.needsPassword && !auth.password) {
    const key = answerKey('password', id);
    const known = answered.get(key);
    if (known) return { ...auth, password: known };
    const typed = await askSecret('password', label);
    if (typed === null) return null;
    answered.set(key, typed);
    return { ...auth, password: typed };
  }

  if (!record.needsPassphrase || !('key' in auth) || auth.passphrase) return auth;
  const key = answerKey('passphrase', id);
  const known = answered.get(key);
  if (known) return { ...auth, passphrase: known };
  const typed = await askSecret('passphrase', label);
  if (typed === null) return null;
  answered.set(key, typed);
  return { ...auth, passphrase: typed };
}

/** The endpoint shape the server takes for an ad-hoc target or hop. */
function endpointOf(
  record: StoredRecord,
  authMethod: AuthMethodInput = record.authMethod,
): QuickEndpoint {
  return {
    host: record.hostname,
    port: record.port,
    username: record.username,
    authMethod,
  };
}

/**
 * Walk a connection's ProxyJump chain and return the hops as decrypted endpoints,
 * outermost-first — the order the transport establishes them in.
 *
 * The vault path resolves this in rite-core, which can decrypt its own rows. Here
 * the server only holds opaque blobs, so the browser — the only side with the keys
 * — has to resolve the chain and hand over the hops. Cycle-guarded and depth-capped
 * like the core resolver; a hop that points at a connection this user can't read is
 * an error rather than a silent direct connection.
 */
function resolveJumpChain(entries: Map<string, Entry>, record: StoredRecord): QuickEndpoint[] {
  const MAX_HOPS = 10;
  const hops: QuickEndpoint[] = [];
  const seen = new Set<string>();
  let next = record.jump?.trim() || null;

  while (next) {
    if (seen.has(next)) throw new Error(`jump-host chain has a cycle at ${next}`);
    seen.add(next);
    if (hops.length >= MAX_HOPS) throw new Error(`jump-host chain too deep (> ${MAX_HOPS} hops)`);
    const hop = entries.get(next);
    if (!hop) throw new Error('a jump host on this connection is not available to you');
    hops.push(endpointOf(hop.record));
    next = hop.record.jump?.trim() || null;
  }

  // Nearest-jump-first → outermost first.
  return hops.reverse();
}

/**
 * The browser-crypto connection source for an accounts session. Merges the
 * per-user vault with every team the user holds a key for; keeps the decrypted
 * records in a ref so `connect` can hand the plaintext target to the server.
 */
export function useAccountsConnectionsSource(): ConnectionsSource {
  const { userKey, publicKey, privateKey } = useServerSession();
  const [connections, setConnections] = useState<ConnectionInfo[]>([]);
  const [selectedConnectionId, setSelectedConnectionId] = useState<string | null>(null);
  const [writableCollections, setWritableCollections] = useState<{ id: string; name: string }[]>(
    [],
  );
  const [collectionList, setCollectionList] = useState<
    {
      id: string;
      name: string;
      color: string | null;
      role: string;
      folders: CollectionFolder[];
      memberCount: number;
      isPersonal: boolean;
      hc: boolean | null;
      // The vocabulary this collection declares (ADR 0016's header). Sealed with the rest.
      // Two shapes: a bare word, or a word with the colour somebody chose for it.
      labels: VocabEntry[];
      hasBoard: boolean;
    }[]
  >([]);
  const entries = useRef<Map<string, Entry>>(new Map());
  const collections = useRef<Map<string, CollectionCtx>>(new Map());

  const refresh = useCallback(async () => {
    if (!userKey || !publicKey || !privateKey) return;
    const map = new Map<string, Entry>();
    const infos: ConnectionInfo[] = [];

    // Personal = a real 1-member collection (ADR 0016): ensure it exists and drain
    // any legacy vault connections into it. It's then loaded like any collection.
    const personalId = await ensurePersonalCollection(publicKey, privateKey, userKey);

    // Collection-shared connections (ADR 0016): only collections I hold a sealed
    // key for are readable. The collection's name/colour and its items are all
    // browser-decrypted; the server only ever saw opaque blobs.
    // No key guard here: the function returns above unless all three are present, so a
    // second check would read as if they could be missing.
    const cols = await Backend.Collections.mine()
      .then((all) => all.filter((c) => c.protectedMetaKey))
      .catch(() => []);
    const ctx = new Map<string, CollectionCtx>();
    const writable: { id: string; name: string; isPersonal: boolean }[] = [];
    // Every readable collection (including empty ones), so the tree can show a
    // node before it has any machine. Personal is one of them (marked).
    const list: {
      id: string;
      name: string;
      color: string | null;
      role: string;
      folders: CollectionFolder[];
      memberCount: number;
      isPersonal: boolean;
      hc: boolean | null;
      // The vocabulary this collection declares (ADR 0016's header). Sealed with the rest.
      // Two shapes: a bare word, or a word with the colour somebody chose for it.
      labels: VocabEntry[];
      hasBoard: boolean;
    }[] = [];
    for (const col of cols) {
      if (!col.protectedMetaKey) continue;
      try {
        const { metaKey, itemsKey } = await unwrapCollectionKeys(publicKey, privateKey, col);
        const header = await decryptCollectionField<CollectionHeader>(metaKey, col.nameEnc).catch(
          () => ({ name: translate('coll.fallbackName'), color: null }) as CollectionHeader,
        );
        const isPersonal = col.id === personalId;
        // The context holds the itemsKey for item reads/writes (ADR 0016 split). A
        // roster-only member (admin meta-add) has no itemsKey → the collection shows
        // its name in the tree but carries no machines until a member seals access.
        if (itemsKey)
          ctx.set(col.id, { key: itemsKey, role: col.role, boardEnc: col.boardEnc ?? null });
        const memberCount = (await Backend.Collections.members(col.id).catch(() => [])).length;
        list.push({
          id: col.id,
          name: isPersonal ? PERSONAL_COLLECTION_NAME : header.name,
          color: header.color,
          role: col.role,
          folders: header.folders ?? [],
          memberCount,
          isPersonal,
          hc: header.hc ?? null,
          labels: header.labels ?? [],
          hasBoard: !!col.boardEnc,
        });
        if (canWrite(col.role))
          writable.push({
            id: col.id,
            name: isPersonal ? PERSONAL_COLLECTION_NAME : header.name,
            isPersonal,
          });
        if (itemsKey)
          for (const it of await Backend.Collections.items(col.id)) {
            try {
              const record = await decryptCollectionField<StoredRecord>(itemsKey, it.blob);
              map.set(it.id, { record, collectionId: col.id });
              // folder stays the record's own (a shared folder inside the collection);
              // the collection itself is carried as first-class metadata for the tree.
              infos.push({
                ...(await toInfo(it.id, record, it.createdAt, it.updatedAt, record.folder)),
                collectionId: col.id,
                collectionName: header.name,
                collectionColor: header.color,
                collectionRole: col.role,
              });
            } catch {
              // Undecryptable item — skip.
            }
          }
      } catch {
        // Collection key or items unavailable — skip this collection.
      }
    }
    collections.current = ctx;
    // Personal sorts first, then by name.
    const byPersonalThenName = <T extends { isPersonal: boolean; name: string }>(a: T, b: T) =>
      a.isPersonal ? -1 : b.isPersonal ? 1 : a.name.localeCompare(b.name);
    setCollectionList([...list].sort(byPersonalThenName));
    setWritableCollections(
      [...writable].sort(byPersonalThenName).map(({ id, name }) => ({ id, name })),
    );

    entries.current = map;
    setConnections(infos);
  }, [userKey, publicKey, privateKey]);

  const select = useCallback((id: string | null) => setSelectedConnectionId(id), []);

  const connect = useCallback(async (conn: ConnectionInfo, command?: string): Promise<string> => {
    const entry = entries.current.get(conn.id);
    if (!entry) throw new Error('connection is not available');
    const { record } = entry;
    // A key named on disk is read by whichever process opens SSH (ADR 0028 §4). In a
    // desktop window that is this computer, which is the point of the support. In a
    // browser it is the server's container, so the request is not made: the server refuses
    // it too, and an error from there would arrive as an authentication failure with
    // nothing naming the cause.
    if (record.authMethod.type === 'publicKey' && !isNativeShell()) {
      throw new Error(translate('connections.keyOnDiskNeedsDesktop'));
    }
    // Server-execute: the decrypted target is handed to the server to run SSH; it
    // is never persisted server-side (ADR 0011 / 0012 client-execute). The jump
    // chain travels with it — the server can't resolve hops it can't decrypt.
    // A key whose passphrase was not kept: ask now (or reuse this session's answer), use
    // it for this call, write nothing. Cancelling is the person saying no, not a failure.
    const authMethod = await authFor(conn.id, record, record.name || conn.name);
    if (authMethod === null) throw new Error('cancelled');
    const sessionId = await Backend.Terminal.quickSshConnect(
      record.hostname,
      record.username,
      record.port,
      authMethod,
      resolveJumpChain(entries.current, record),
      // Which item this is. An instance that forbids ad-hoc Quick SSH must still open
      // what its members saved, and this is the part of the request the server can check.
      // No collection (a local-vault machine) means no claim to make: there the policy
      // does not apply, because there is no server to set it.
      entry.collectionId ? { collectionId: entry.collectionId, itemId: conn.id } : undefined,
      // The program the channel runs, when there is one. This is the route a browser
      // reaches a collection's machine by, so an agent's resume line travels here.
      command,
    );
    // Record this user's own "last connected" locally (passive status, ADR 0017).
    recordLastUsed(conn.id);
    return sessionId;
  }, []);

  /** The files counterpart of `connect` (ADR 0034): the same decrypted target, the same gate. */
  const openFiles = useCallback(async (conn: ConnectionInfo): Promise<string> => {
    const entry = entries.current.get(conn.id);
    if (!entry) throw new Error('connection is not available');
    const { record } = entry;
    if (record.authMethod.type === 'publicKey' && !isNativeShell()) {
      throw new Error(translate('connections.keyOnDiskNeedsDesktop'));
    }
    const authMethod = await authFor(conn.id, record, record.name || conn.name);
    if (authMethod === null) throw new Error('cancelled');
    const opened = await SftpApi.openQuick({
      host: record.hostname,
      port: record.port,
      username: record.username,
      authMethod,
      jumps: resolveJumpChain(entries.current, record),
      ...(entry.collectionId ? { collectionId: entry.collectionId, itemId: conn.id } : {}),
    });
    return opened.sftpId;
  }, []);

  /**
   * Hand back what this machine stores (ADR 0024 §5).
   *
   * No request is made: the browser decrypted this record to be able to connect at all,
   * which is also why neither check below is a boundary the server could hold. They stop
   * the accidents that actually happen — a secret on screen in a screen share, a casual
   * copy — and the boundary that holds is membership, because sharing an item shares its
   * secret by construction.
   */
  const reveal = useCallback(async (conn: ConnectionInfo): Promise<RevealedSecret> => {
    if (useServerSession.getState().mode?.allowSecretReveal === false) {
      throw new Error('this server keeps its stored secrets unreadable');
    }
    // A viewer may use a credential and not extract it — what the role means, so not a
    // setting. An administrator may turn reveal off for everyone and cannot turn it on here.
    if (conn.collectionRole === 'viewer') {
      throw new Error('a viewer can connect with this machine but not read its secret');
    }
    const entry = entries.current.get(conn.id);
    if (!entry) throw new Error('connection is not available');
    const auth = entry.record.authMethod;
    switch (auth.type) {
      case 'password':
        return { password: auth.password };
      case 'publicKey':
        return { keyPath: auth.keyPath, passphrase: auth.passphrase ?? null };
      case 'vaultKey':
        return { key: auth.key, passphrase: auth.passphrase ?? null };
      default:
        return {};
    }
  }, []);

  const remove = useCallback(
    async (id: string) => {
      const entry = entries.current.get(id);
      if (!entry) return;
      if (entry.collectionId) {
        const ctx = collections.current.get(entry.collectionId);
        if (!ctx || !canWrite(ctx.role))
          throw new Error('you do not have write access to this collection');
        await Backend.Collections.deleteItem(entry.collectionId, id);
      } else {
        await Backend.Vault.deleteConnection(id);
      }
      await refresh();
    },
    [refresh],
  );

  const create = useCallback(
    async (input: CreateConnectionInput) => {
      const record = recordFromCreate(input);
      // Every machine lives in a collection (ADR 0016 — Personal is a real one).
      // Collection writes are gated on owner/editor.
      if (input.collectionId) {
        const ctx = collections.current.get(input.collectionId);
        if (!ctx || !canWrite(ctx.role))
          throw new Error('you do not have write access to this collection');
        const blob = await encryptCollectionField(ctx.key, record);
        await Backend.Collections.createItem(input.collectionId, blob);
        await refresh();
        return;
      }
      // No target (shouldn't happen in the accounts UI) → legacy per-user vault.
      if (!userKey) throw new Error('vault is locked');
      const blob = await encryptRecord(userKey, record);
      await Backend.Vault.createConnection(blob);
      await refresh();
    },
    [userKey, refresh],
  );

  const update = useCallback(
    async (input: UpdateConnectionInput) => {
      if (!userKey) throw new Error('vault is locked');
      const entry = entries.current.get(input.id);
      if (!entry) throw new Error('connection is not available');
      if (entry.collectionId) {
        const ctx = collections.current.get(entry.collectionId);
        if (!ctx || !canWrite(ctx.role))
          throw new Error('you do not have write access to this collection');
        const blob = await encryptCollectionField(ctx.key, applyUpdate(entry.record, input));
        await Backend.Collections.updateItem(entry.collectionId, input.id, blob);
        await refresh();
        return;
      }
      const blob = await encryptRecord(userKey, applyUpdate(entry.record, input));
      await Backend.Vault.updateConnection(input.id, blob);
      await refresh();
    },
    [userKey, refresh],
  );

  // Read a collection's Board: decrypt its stored blob with the itemsKey I hold. No
  // blob (or no key) → an empty board. Malformed content is dropped defensively.
  const readBoard = useCallback(async (collectionId: string): Promise<BoardCard[]> => {
    const ctx = collections.current.get(collectionId);
    if (!ctx || !ctx.boardEnc) return [];
    try {
      return parseBoard(await decryptCollectionField<unknown>(ctx.key, ctx.boardEnc));
    } catch {
      return [];
    }
  }, []);

  // Save a collection's Board: re-encrypt the whole board with the itemsKey and
  // persist it (editor+). An empty board clears the stored blob. Refreshes after.
  const saveBoard = useCallback(
    async (collectionId: string, cards: BoardCard[]) => {
      const ctx = collections.current.get(collectionId);
      if (!ctx) throw new Error('collection is not available');
      if (!canWrite(ctx.role)) throw new Error('you do not have write access to this collection');
      const blob = cards.length ? await encryptCollectionField(ctx.key, cards) : null;
      await Backend.Collections.setBoard(collectionId, blob);
      // Keep the in-RAM copy in sync so an immediate re-open shows the change even
      // before the async refresh completes.
      ctx.boardEnc = blob;
      await refresh();
    },
    [refresh],
  );

  // Accounts path: the browser holds the decrypted target, so it hands it to the
  // server to exec (client-execute, like connect). Jump chain isn't carried yet.
  const execRemote = useCallback(async (conn: ConnectionInfo, command: string) => {
    const entry = entries.current.get(conn.id);
    if (!entry) throw new Error('connection is not available');
    const { record } = entry;
    const auth = await authFor(conn.id, record, record.name || conn.name);
    if (auth === null) throw new Error('cancelled');
    return Backend.Terminal.machineExecQuick(
      { ...endpointOf(record, auth), jumps: resolveJumpChain(entries.current, record) },
      command,
      // Which item this is, as `connect` sends it: an instance that forbids ad-hoc Quick
      // SSH must still run a probe on what its members saved.
      entry.collectionId ? { collectionId: entry.collectionId, itemId: conn.id } : undefined,
    );
  }, []);

  // Discovery on an accounts connection: the same client-execute shape as `execRemote`,
  // on the agents route so the agent gate is the one that answers.
  const probeAgents = useCallback(async (conn: ConnectionInfo, command: string) => {
    const entry = entries.current.get(conn.id);
    if (!entry) throw new Error('connection is not available');
    const { record } = entry;
    const auth = await authFor(conn.id, record, record.name || conn.name);
    if (auth === null) throw new Error('cancelled');
    return Backend.Terminal.agentProbeQuick(
      { ...endpointOf(record, auth), jumps: resolveJumpChain(entries.current, record) },
      command,
      entry.collectionId ? { collectionId: entry.collectionId, itemId: conn.id } : undefined,
    );
  }, []);

  // Removing one conversation on an accounts connection: the same client-execute shape
  // again, on the manage route.
  const manageAgents = useCallback(async (conn: ConnectionInfo, command: string) => {
    const entry = entries.current.get(conn.id);
    if (!entry) throw new Error('connection is not available');
    const { record } = entry;
    const auth = await authFor(conn.id, record, record.name || conn.name);
    if (auth === null) throw new Error('cancelled');
    return Backend.Terminal.agentManageQuick(
      { ...endpointOf(record, auth), jumps: resolveJumpChain(entries.current, record) },
      command,
      entry.collectionId ? { collectionId: entry.collectionId, itemId: conn.id } : undefined,
    );
  }, []);

  // Port forwards on an accounts connection: same client-execute shape as connect —
  // the target and its hops are only readable here, so they travel on the request.
  const startForward = useCallback<NonNullable<ConnectionsSource['startForward']>>(
    async (conn, forward) => {
      const entry = entries.current.get(conn.id);
      if (!entry) throw new Error('connection is not available');
      const { record } = entry;
      const auth = await authFor(conn.id, record, record.name || conn.name);
      if (auth === null) throw new Error('cancelled');
      return Backend.Terminal.startQuickForward({
        connectionId: conn.id,
        target: { ...endpointOf(record, auth), jumps: resolveJumpChain(entries.current, record) },
        origin: entry.collectionId
          ? { collectionId: entry.collectionId, itemId: conn.id }
          : undefined,
        bindHost: forward.bindHost ?? undefined,
        localPort: forward.localPort,
        remoteHost: forward.remoteHost,
        remotePort: forward.remotePort,
      });
    },
    [],
  );

  /**
   * The collection's header, rewritten: its name, its colour, its health-check opt-out
   * and — when given — the vocabulary it declares.
   *
   * THE SERVER HAD NO WRITE PATH FOR THIS AT ALL, which was not a decision: the local
   * vault's source has had one since collections were unified, and every screen that
   * edits a collection is gated on it. So on a server the inline rename dialog opened and
   * could not save, the collection's `Labels` button was absent, and a collection's own
   * words — the scope ADR 0016's addendum gives to its members — could be declared
   * nowhere. The Collections page writes this same header to change a colour
   * (`patchHeader`), so the path existed and only this end of it was missing.
   *
   * SPREAD AND NOT REBUILT. `personal` marks the auto-provisioned collection and is how
   * Personal is found at all; `folders` is the shared structure. A header assembled field
   * by field here would drop both, which is the kind of loss that reads as data
   * corruption and is one missing line.
   *
   * `labels` absent keeps what is stored, as the contract says: the rename dialog sends
   * no vocabulary and must not clear one.
   */
  const renameCollection = useCallback<NonNullable<ConnectionsSource['renameCollection']>>(
    async (id, name, color, hc, labels) => {
      if (!publicKey || !privateKey) throw new Error('session keys unavailable');
      const { metaKey, header } = await readCollectionHeader(id, publicKey, privateKey);
      await writeCollectionHeader(id, metaKey, {
        ...header,
        name,
        color,
        hc,
        ...(labels !== undefined ? { labels } : {}),
      });
      await refresh();
    },
    [publicKey, privateKey, refresh],
  );

  return {
    connections,
    selectedConnectionId,
    refresh,
    select,
    remove,
    connect,
    openFiles,
    create,
    update,
    reveal,
    writableCollections,
    renameCollection,
    collections: collectionList,
    readBoard,
    saveBoard,
    execRemote,
    probeAgents,
    manageAgents,
    startForward,
    isServerContext: true,
  };
}
