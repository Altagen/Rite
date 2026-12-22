/**
 * Snippets: a person's library of reusable commands.
 *
 * A snippet is a named command typed into a terminal — the focused pane, every open pane,
 * or a new one from the split menu. Running types the lines (+ Enter) into the session.
 *
 * THE LIBRARY FOLLOWS THE PERSON, NOT THE DEVICE (0.3.2). It lived in the device store,
 * so a second computer started empty and a vault opened elsewhere brought none. It now
 * has the marks' two supports (see `store/marks.ts`): the local vault's sealed document,
 * or a blob sealed under the account's key that the server stores and cannot read. A
 * saved command can name a host, a path or a token, so with no vault there is no library.
 *
 * EMPTY BY DEFAULT. Four example commands used to appear on first run; a library is the
 * person's own, filled by hand or by importing a file.
 *
 * The device library from before 0.3.2 is merged into the first support that opens, by
 * the import rule (see `mergeSnippets`), then dropped from the device once that is saved.
 * Merged whatever the support holds: a second device upgrading later must not keep its
 * library stranded in `device.json`, where nothing shows it.
 *
 * A KEPT DOCUMENT THAT DOES NOT READ IS NOT EMPTY. Text that is not JSON, or a shape this
 * build does not know (a later `version`), leaves the library read-only: nothing is
 * written, nothing is merged in, so the first Add cannot replace it.
 */

import { create } from 'zustand';
import { Backend } from '../utils/backend';
import { deviceStore } from '../utils/deviceStore';
import { useServerSession } from './serverSessionStore';
import { encryptString, decryptString } from '../utils/vaultCrypto';
import {
  acceptedSnippets,
  cleanCategory,
  cleanCommand,
  cleanName,
  formatSnippets,
  importSnippets,
  mergeSnippets,
  newSnippetId,
  readKept,
  SNIPPETS_MAX,
  type ImportResult,
  type Snippet,
} from './snippetsFormat';

export type { Snippet };

/** Where the library lived before 0.3.2. Read once, to merge it into the support. */
export const DEVICE_KEY = 'rite-snippets';

function read(text: string): Snippet[] {
  try {
    return acceptedSnippets(JSON.parse(text));
  } catch {
    return [];
  }
}

/**
 * Send a snippet to a session: its lines are typed in order, so the shell runs them one
 * after another (like pasting) — no `&&` chaining needed. The library's Run and the
 * palette's snippet rows both come here, so the two cannot drift.
 */
export async function sendSnippet(sessionId: string, command: string): Promise<void> {
  const script = `${command.replace(/\n+$/, '')}\n`;
  const bytes = Array.from(new TextEncoder().encode(script));
  await Backend.Terminal.sendTerminalInput(sessionId, bytes).catch(() => {});
}

/** Thrown by `add` on a full library, so the screen can say so. */
export const FULL = 'snippets-full';

const unseal = async (key: Uint8Array, blob: string): Promise<string> =>
  new TextDecoder().decode(await decryptString(key, blob));
const seal = (key: Uint8Array, text: string): Promise<string> =>
  encryptString(key, new TextEncoder().encode(text));

/** The pre-0.3.2 device library, or nothing. */
function deviceLibrary(): Snippet[] {
  const raw = deviceStore.getItem(DEVICE_KEY);
  return raw === null ? [] : read(raw);
}

/** Fields as a form hands them over, cleaned here so every caller keeps the same rules. */
export interface SnippetInput {
  name: string;
  command: string;
  category?: string;
}

interface SnippetsState {
  snippets: Snippet[];
  loaded: boolean;
  /**
   * Which support answered, or `null` when there is none (no vault, or an older server).
   *
   * With none, `snippets` is the device's library from before 0.3.2, READ-ONLY: it can be
   * run and exported, never edited, and it is not moved anywhere. A 0.3.2 client on a
   * 0.3.1 server keeps the commands it had instead of losing sight of them.
   */
  support: 'vault' | 'account' | null;
  /** The support holds a document this build does not read: kept as it is, not written. */
  unreadable: boolean;
  load: () => Promise<void>;
  add: (input: SnippetInput) => Promise<void>;
  update: (id: string, input: SnippetInput) => Promise<void>;
  remove: (id: string) => Promise<void>;
  /** Merge a file's snippets in. Throws on a file that is not a snippets file. */
  importText: (text: string) => Promise<ImportResult>;
}

const cleaned = (input: SnippetInput) => {
  const category = cleanCategory(input.category ?? '');
  return {
    name: cleanName(input.name),
    command: cleanCommand(input.command),
    ...(category ? { category } : {}),
  };
};

export const useSnippets = create<SnippetsState>((set, get) => {
  /** Written first, then held: a snippet that failed to save must not be on screen. */
  const save = async (next: Snippet[]) => {
    const { userKey } = useServerSession.getState();
    if (get().support === null) {
      throw new Error('snippets: no vault to keep this in');
    }
    const text = formatSnippets(next);
    if (userKey) await Backend.UserSnippets.set(await seal(userKey, text));
    else await Backend.Snippets.put(text);
    set({ snippets: next, support: userKey ? 'account' : 'vault' });
  };

  /**
   * The device's old library merged into the support that opened, once. The device key
   * goes only after the merge is saved: a failed save keeps it for the next open.
   */
  const adopt = async (held: Snippet[]): Promise<Snippet[]> => {
    const old = deviceLibrary();
    if (!old.length) return held;
    const { next, added } = mergeSnippets(held, old);
    try {
      if (added) await save(next);
    } catch {
      return held;
    }
    deviceStore.removeItem(DEVICE_KEY);
    return next;
  };

  /** A kept document that does not read: shown as no support, and never written. */
  const leaveAlone = () =>
    set({ snippets: deviceLibrary(), loaded: true, support: null, unreadable: true });

  return {
    snippets: [],
    loaded: false,
    support: null,
    unreadable: false,

    load: async () => {
      const { userKey } = useServerSession.getState();
      set({ unreadable: false });
      if (userKey) {
        let text: string;
        try {
          const row = await Backend.UserSnippets.get();
          text = row.blob ? await unseal(userKey, row.blob) : '';
        } catch {
          // An older server has no route, and a blob that will not open is not an empty
          // one: either way nothing is offered for writing, so nothing is overwritten.
          set({ snippets: deviceLibrary(), loaded: true, support: null });
          return;
        }
        const held = text ? readKept(text) : [];
        if (!held) return leaveAlone();
        set({ support: 'account' });
        set({ snippets: await adopt(held), loaded: true });
        return;
      }
      let text: string | null | undefined;
      try {
        text = (await Backend.Snippets.get()).text;
      } catch {
        set({ snippets: deviceLibrary(), loaded: true, support: null });
        return;
      }
      if (text === null || text === undefined) {
        set({ snippets: deviceLibrary(), loaded: true, support: null });
        return;
      }
      const held = text ? readKept(text) : [];
      if (!held) return leaveAlone();
      set({ support: 'vault' });
      set({ snippets: await adopt(held), loaded: true });
    },

    add: async (input) => {
      if (get().snippets.length >= SNIPPETS_MAX) throw new Error(FULL);
      await save([...get().snippets, { id: newSnippetId(), ...cleaned(input) }]);
    },
    update: async (id, input) => {
      await save(get().snippets.map((s) => (s.id === id ? { id, ...cleaned(input) } : s)));
    },
    remove: async (id) => {
      await save(get().snippets.filter((s) => s.id !== id));
    },
    importText: async (text) => {
      const result = importSnippets(get().snippets, text);
      if (result.added) await save(result.next);
      return result;
    },
  };
});
