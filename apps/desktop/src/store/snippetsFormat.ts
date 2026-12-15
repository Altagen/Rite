/**
 * The snippets document: a person's command library, as it is kept and as it travels.
 *
 * Imports nothing, so `e2e/snippets-check.mjs` loads the shipped shape rather than a copy
 * — the arrangement `marksFormat.ts` has.
 *
 * TWO SHAPES, ONE WALK. The document Rite keeps carries ids; a file someone exports does
 * not, because an id means nothing in another vault and two imports of one file must not
 * fight over them. Both are read by `acceptedSnippets`, so a file written by hand, or by
 * an older build, goes through the same checks as Rite's own.
 */

export interface Snippet {
  id: string;
  name: string;
  /** One command per line, typed in order. */
  command: string;
  /** A free word to group by. Absent is the "no category" group. */
  category?: string;
}

/** How long a name may be. */
export const NAME_MAX = 60;
/** How long a category may be. */
export const CATEGORY_MAX = 32;
/** How long a command may be: a script, not a file. */
export const COMMAND_MAX = 4000;
/** How many snippets one library holds. */
export const SNIPPETS_MAX = 500;

/** What an exported file says it is, so an import can refuse anything else. */
export const EXPORT_KIND = 'rite-snippets';

const oneLine = (raw: string, max: number): string => raw.replace(/\s+/g, ' ').trim().slice(0, max);

/** A command as it is kept: trailing blank lines and spaces dropped, capped. */
export const cleanCommand = (raw: string): string =>
  raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.replace(/\s+$/, ''))
    .join('\n')
    .replace(/^\n+|\n+$/g, '')
    .slice(0, COMMAND_MAX);

export const cleanName = (raw: string): string => oneLine(raw, NAME_MAX);
export const cleanCategory = (raw: string): string => oneLine(raw, CATEGORY_MAX);

/** A fresh id. Random, because two windows can add at once. */
export const newSnippetId = (): string =>
  `s-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;

/**
 * The snippets a parsed document holds: rows with a name and a command, cleaned.
 *
 * Accepts the kept document (`{ version, snippets }`), an export (`{ kind, snippets }`)
 * and a bare array, which is what the device store held before 0.3.2. A row with no id
 * gets one; a repeated id gets a new one rather than shadowing the first.
 */
export function acceptedSnippets(parsed: unknown): Snippet[] {
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object'
      ? (parsed as { snippets?: unknown }).snippets
      : undefined;
  if (!Array.isArray(list)) return [];
  const out: Snippet[] = [];
  const ids = new Set<string>();
  for (const row of list) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    if (typeof r.name !== 'string' || typeof r.command !== 'string') continue;
    const name = cleanName(r.name);
    const command = cleanCommand(r.command);
    if (!name || !command) continue;
    let id = typeof r.id === 'string' && r.id ? r.id : newSnippetId();
    while (ids.has(id)) id = newSnippetId();
    ids.add(id);
    const category = typeof r.category === 'string' ? cleanCategory(r.category) : '';
    out.push({ id, name, command, ...(category ? { category } : {}) });
    if (out.length === SNIPPETS_MAX) break;
  }
  return out;
}

/**
 * The snippets of a kept document's text, or `null` when the text is not one this build
 * can write back: not JSON, no `snippets` list, or another `version`.
 *
 * `null` is not "empty". A library written by a later build, or damaged, is left alone:
 * the store offers it read-only, so the first Add cannot replace it.
 */
export function readKept(text: string): Snippet[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (Array.isArray(parsed)) return acceptedSnippets(parsed);
  if (!parsed || typeof parsed !== 'object') return null;
  const doc = parsed as { version?: unknown; snippets?: unknown };
  if (doc.version !== undefined && doc.version !== 1) return null;
  if (!Array.isArray(doc.snippets)) return null;
  return acceptedSnippets(parsed);
}

/** The document as it is kept. Versioned, so a later shape is told apart. */
export const formatSnippets = (snippets: Snippet[]): string =>
  JSON.stringify({ version: 1, snippets }, null, 2);

/** A file to export: no ids, and a kind an import checks. */
export const exportSnippets = (snippets: Snippet[]): string =>
  JSON.stringify(
    {
      kind: EXPORT_KIND,
      version: 1,
      snippets: snippets.map(({ name, command, category }) => ({
        name,
        command,
        ...(category ? { category } : {}),
      })),
    },
    null,
    2,
  );

/** What an import did, so the screen can say it. */
export interface ImportResult {
  next: Snippet[];
  added: number;
  /** Already in the library: same name and same command. */
  skipped: number;
}

const sameKey = (s: Pick<Snippet, 'name' | 'command'>) =>
  `${s.name.toLowerCase()}\u0000${s.command}`;

/**
 * `text` merged into `current`. Throws on text that is not a snippets file at all, so the
 * screen can tell "nothing new" from "wrong file".
 *
 * A row already held, by name and command, is skipped: importing one file twice adds
 * nothing the second time. A row with the name of another but a different command is
 * added beside it; renaming somebody's snippet on import would be an edit they did not
 * make.
 */
export function importSnippets(current: Snippet[], text: string): ImportResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('not-json');
  }
  const isObject = !!parsed && typeof parsed === 'object' && !Array.isArray(parsed);
  const known =
    Array.isArray(parsed) ||
    (isObject &&
      ((parsed as { kind?: unknown }).kind === EXPORT_KIND ||
        Array.isArray((parsed as { snippets?: unknown }).snippets)));
  if (!known) throw new Error('not-snippets');
  return mergeSnippets(current, acceptedSnippets(parsed));
}

/**
 * `incoming` merged into `current` by the import rule: a row held by name and command is
 * skipped, a same name with another command is added beside it, nothing past the cap.
 * Every added row gets a fresh id, so it cannot shadow one already held.
 */
export function mergeSnippets(current: Snippet[], incoming: Snippet[]): ImportResult {
  const held = new Set(current.map(sameKey));
  const ids = new Set(current.map((s) => s.id));
  const next = [...current];
  let added = 0;
  let skipped = 0;
  for (const s of incoming) {
    if (held.has(sameKey(s))) {
      skipped++;
      continue;
    }
    if (next.length >= SNIPPETS_MAX) {
      skipped++;
      continue;
    }
    let id = newSnippetId();
    while (ids.has(id)) id = newSnippetId();
    ids.add(id);
    held.add(sameKey(s));
    next.push({ ...s, id });
    added++;
  }
  return { next, added, skipped };
}

/** The categories in use, one spelling each (the first seen), sorted. */
export function categoriesOf(snippets: Snippet[]): string[] {
  const seen = new Map<string, string>();
  for (const s of snippets) {
    if (s.category && !seen.has(s.category.toLowerCase())) {
      seen.set(s.category.toLowerCase(), s.category);
    }
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}

/**
 * The library in groups: one per category, sorted, then the uncategorised last. Within a
 * group, by name. A category is compared folded, so `Docker` and `docker` are one group
 * under the first spelling.
 */
export function groupedSnippets(
  snippets: Snippet[],
): { category: string | null; snippets: Snippet[] }[] {
  const names = categoriesOf(snippets);
  const byName = (a: Snippet, b: Snippet) => a.name.localeCompare(b.name);
  const groups = names.map((category) => ({
    category,
    snippets: snippets
      .filter((s) => s.category?.toLowerCase() === category.toLowerCase())
      .sort(byName),
  }));
  const loose = snippets.filter((s) => !s.category).sort(byName);
  return loose.length ? [...groups, { category: null, snippets: loose }] : groups;
}

/** Does a snippet match a search: its name, its category or any line of its command. */
export const snippetMatches = (s: Snippet, query: string): boolean => {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [s.name, s.category ?? '', s.command].some((v) => v.toLowerCase().includes(q));
};
