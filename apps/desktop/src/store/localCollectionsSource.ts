/**
 * The local vault's connection source (ADR 0018).
 *
 * A vault holds collections exactly as a server does, so the sidebar, the
 * collection views and the Board all work the same in both contexts. What differs
 * is where the decryption happens: rite-core owns the master key and answers in
 * plaintext over loopback, so nothing in this file holds a key and no machine it
 * receives carries credentials — `authType` says how a machine authenticates, never
 * with what. Connecting stays "by id"; the core resolves and decrypts.
 *
 * Contrast `accountsConnectionsSource`, which is the zero-knowledge mirror of this:
 * there the browser holds the keys because the server must not.
 */

import { useCallback, useRef, useState } from 'react';
import type { VocabEntry } from './labelsFormat';
import { SftpApi } from '../utils/sftpApi';
import { Backend, type LocalCollection } from '../utils/backend';
import {
  type ConnectionInfo,
  type RevealedSecret,
  type ConnectionsSource,
  type CreateConnectionInput,
  type UpdateConnectionInput,
} from './connectionsStore';
import { askSecret, type SecretKind } from '../utils/secretPrompt';
import { type BoardCard, parseBoard } from '../utils/board';

/** True for `path` itself and anything nested under it. */
function underPath(folder: string | null | undefined, path: string): boolean {
  return folder === path || (folder?.startsWith(`${path}/`) ?? false);
}

/** The record shape stored inside a collection item — the browser's StoredRecord. */
function recordFromInput(input: CreateConnectionInput) {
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
    // What this machine does NOT keep, so opening it knows to ask (ADR 0024 §4). The
    // accounts path records the same two on its own StoredRecord.
    needsPassphrase: input.needsPassphrase ?? false,
    needsPassword: input.needsPassword ?? false,
  };
}

/**
 * Secrets typed this session, keyed by kind and machine id — the local vault's copy of
 * what `accountsConnectionsSource` keeps, and for the same reason: a dashboard fires one
 * request per card, so asking per operation would ask four times over. In memory, for the
 * life of the page, written nowhere.
 */
const answered = new Map<string, string>();

/**
 * The secret this machine does not keep, asked for once (ADR 0024 §4).
 *
 * `undefined` ⇒ nothing to ask: the record holds what it needs. `null` ⇒ the person
 * cancelled, which callers report as "they said no" and not as a failure.
 *
 * Why the flags and not a guess: password authentication with nothing stored always wants
 * a password, but a key holding no passphrase may simply not have one — so the record has
 * to say, and `needsPassphrase` is what it says. The local vault never recorded it before,
 * which is why a local machine saved with the box unticked failed to authenticate instead
 * of asking.
 */
async function sessionSecretFor(c: ConnectionInfo): Promise<string | null | undefined> {
  const kind: SecretKind | null = c.needsPassword
    ? 'password'
    : c.needsPassphrase
      ? 'passphrase'
      : null;
  if (!kind) return undefined;
  const key = `${kind}:${c.id}`;
  const known = answered.get(key);
  if (known) return known;
  const typed = await askSecret(kind, c.name);
  if (typed === null) return null;
  answered.set(key, typed);
  return typed;
}

export function useLocalCollectionsSource(): ConnectionsSource {
  const [connections, setConnections] = useState<ConnectionInfo[]>([]);
  const [selectedConnectionId, setSelectedConnectionId] = useState<string | null>(null);
  const [collectionList, setCollectionList] = useState<LocalCollection[]>([]);
  /** item id → which collection holds it, so update/delete know where to write. */
  const owner = useRef<Map<string, string>>(new Map());

  const refresh = useCallback(async () => {
    const cols = await Backend.Local.collections();
    const all: ConnectionInfo[] = [];
    const where = new Map<string, string>();
    for (const c of cols) {
      for (const m of await Backend.Local.machines(c.id)) {
        where.set(m.id, c.id);
        all.push(m);
      }
    }
    owner.current = where;
    setCollectionList(cols);
    setConnections(all);
  }, []);

  const select = useCallback((id: string | null) => setSelectedConnectionId(id), []);

  const create = useCallback(
    async (input: CreateConnectionInput) => {
      // No loose machines (ADR 0016): a machine is always created inside a
      // collection, and a local vault has no Personal to fall back on.
      if (!input.collectionId) throw new Error('pick a collection for this machine');
      await Backend.Local.createMachine(input.collectionId, recordFromInput(input));
      await refresh();
    },
    [refresh],
  );

  /**
   * Ask rite-core for this machine's stored secret (ADR 0024 §5).
   *
   * The only context where the refusal is real: the key lives in that process, so
   * `allow_secret_reveal` off means the route answers 403 and that is the end of it.
   */
  const reveal = useCallback(async (conn: ConnectionInfo): Promise<RevealedSecret> => {
    const collectionId = owner.current.get(conn.id);
    if (!collectionId) throw new Error('connection is not available');
    return Backend.Local.machineSecret(collectionId, conn.id);
  }, []);

  const update = useCallback(
    async (input: UpdateConnectionInput) => {
      const collectionId = owner.current.get(input.id);
      if (!collectionId) throw new Error('connection is not available');
      // Send only what changed. The core merges onto the stored record, which is
      // the only way an edit that never saw the password can keep it — a machine
      // comes back with `authType` and never the credentials themselves.
      const { id: _id, ...patch } = input;
      await Backend.Local.updateMachine(collectionId, input.id, patch);
      await refresh();
    },
    [refresh],
  );

  const remove = useCallback(
    async (id: string) => {
      const collectionId = owner.current.get(id);
      if (!collectionId) return;
      await Backend.Local.deleteMachine(collectionId, id);
      await refresh();
    },
    [refresh],
  );

  // Connecting is by id: the core resolves the machine, decrypts it and opens SSH,
  // so credentials never pass through here.
  const connect = useCallback(
    async (c: ConnectionInfo, command?: string) => {
      const secret = await sessionSecretFor(c);
      if (secret === null) throw new Error('cancelled');
      const id = await Backend.Terminal.connectTerminal(c.id, secret, command);
      void refresh(); // pick up the new "last used"
      return id;
    },
    [refresh],
  );

  const openFiles = useCallback(async (c: ConnectionInfo) => {
    const secret = await sessionSecretFor(c);
    if (secret === null) throw new Error('cancelled');
    return (await SftpApi.open(c.id, secret ?? undefined)).sftpId;
  }, []);

  const createCollection = useCallback(
    async (name: string, color: string | null, hc: boolean | null) => {
      const created = await Backend.Local.createCollection(name, color);
      // A fresh collection health-checks like the rest; only the opt-out has to be
      // written, and the header it lives in exists only once the collection does.
      if (hc === false) await Backend.Local.updateCollection({ id: created.id, name, color, hc });
      await refresh();
      return created.id;
    },
    [refresh],
  );

  const renameCollection = useCallback(
    async (
      id: string,
      name: string,
      color: string | null,
      hc: boolean | null,
      labels?: VocabEntry[],
    ) => {
      await Backend.Local.updateCollection({ id, name, color, hc, labels });
      await refresh();
    },
    [refresh],
  );

  /**
   * Add or rename a folder. Folders live in the collection's encrypted header, which
   * the core rewrites — and a rename has to re-tag the machines under the old path
   * too, or they would keep pointing at a folder that no longer exists.
   */
  const saveFolder = useCallback(
    async ({
      collectionId,
      path,
      color,
      from,
    }: {
      collectionId: string;
      path: string;
      color: string | null;
      from?: string;
    }) => {
      const current = collectionList.find((c) => c.id === collectionId);
      if (!current) throw new Error('collection is not available');
      const folders = (current.folders ?? []).map((f) => ({
        name: f.name,
        color: f.color ?? null,
      }));
      const rewrite = (folder: string) =>
        folder === from ? path : `${path}${folder.slice(from!.length)}`;
      const next = from
        ? // Rename: move the folder and anything nested under it.
          folders.map((f) =>
            underPath(f.name, from)
              ? { name: rewrite(f.name), color: f.name === from ? color : f.color }
              : f,
          )
        : [...folders.filter((f) => f.name !== path), { name: path, color }];
      await Backend.Local.updateCollection({
        id: collectionId,
        name: current.name,
        color: current.color ?? null,
        folders: next,
      });
      if (from) {
        for (const c of connections) {
          if (c.collectionId === collectionId && underPath(c.folder, from)) {
            await Backend.Local.updateMachine(collectionId, c.id, { folder: rewrite(c.folder!) });
          }
        }
      }
      await refresh();
    },
    [collectionList, connections, refresh],
  );

  /**
   * Delete a folder. It leaves the header and everything that lived under it moves
   * up to its parent — the same rule as the accounts path, so a folder is never a
   * way to lose machines.
   */
  const deleteFolder = useCallback(
    async (collectionId: string, path: string) => {
      const current = collectionList.find((c) => c.id === collectionId);
      if (!current) throw new Error('collection is not available');
      const cut = path.lastIndexOf('/');
      const parent = cut === -1 ? null : path.slice(0, cut);
      const reparent = (folder: string) => {
        if (folder === path) return parent;
        const rest = folder.slice(path.length + 1);
        return parent ? `${parent}/${rest}` : rest;
      };
      await Backend.Local.updateCollection({
        id: collectionId,
        name: current.name,
        color: current.color ?? null,
        folders: (current.folders ?? [])
          .filter((f) => !underPath(f.name, path))
          .map((f) => ({ name: f.name, color: f.color ?? null })),
      });
      for (const c of connections) {
        if (c.collectionId === collectionId && underPath(c.folder, path)) {
          await Backend.Local.updateMachine(collectionId, c.id, { folder: reparent(c.folder!) });
        }
      }
      await refresh();
    },
    [collectionList, connections, refresh],
  );

  const deleteCollection = useCallback(
    async (id: string) => {
      await Backend.Local.deleteCollection(id);
      await refresh();
    },
    [refresh],
  );

  const readBoard = useCallback(async (collectionId: string): Promise<BoardCard[]> => {
    return parseBoard(await Backend.Local.board(collectionId));
  }, []);

  const saveBoard = useCallback(
    async (collectionId: string, cards: BoardCard[]) => {
      await Backend.Local.setBoard(collectionId, cards);
      await refresh();
    },
    [refresh],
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
    // Every local collection is writable: there are no roles without members.
    writableCollections: collectionList.map((c) => ({ id: c.id, name: c.name })),
    collections: collectionList.map((c) => ({
      id: c.id,
      name: c.name,
      color: c.color ?? null,
      role: 'owner',
      folders: (c.folders ?? []).map((f) => ({ name: f.name, color: f.color ?? null })),
      memberCount: 1,
      // No Personal in a local vault (ADR 0018) — every collection is equal.
      isPersonal: false,
      hc: c.hc ?? null,
      labels: c.labels ?? [],
      hasBoard: c.hasBoard,
    })),
    createCollection,
    renameCollection,
    saveFolder,
    deleteFolder,
    deleteCollection,
    readBoard,
    saveBoard,
    // The dashboard's cards and a port forward open SSH too, so they ask as `connect`
    // does — one resolver, so a path added later cannot forget.
    execRemote: async (c, command) => {
      const secret = await sessionSecretFor(c);
      if (secret === null) throw new Error('cancelled');
      return Backend.Terminal.machineExec(c.id, command, secret);
    },
    // Discovery asks the same way, on the agents route: one gate per question.
    probeAgents: async (c, command) => {
      const secret = await sessionSecretFor(c);
      if (secret === null) throw new Error('cancelled');
      return Backend.Terminal.agentProbe(c.id, command, secret);
    },
    // And removing one asks the same way, on the manage route.
    manageAgents: async (c, command) => {
      const secret = await sessionSecretFor(c);
      if (secret === null) throw new Error('cancelled');
      return Backend.Terminal.agentManage(c.id, command, secret);
    },
    startForward: async (c, f) => {
      const secret = await sessionSecretFor(c);
      if (secret === null) throw new Error('cancelled');
      return Backend.Terminal.startForward({
        connectionId: c.id,
        bindHost: f.bindHost ?? undefined,
        localPort: f.localPort,
        remoteHost: f.remoteHost,
        remotePort: f.remotePort,
        sessionSecret: secret,
      });
    },
  };
}
