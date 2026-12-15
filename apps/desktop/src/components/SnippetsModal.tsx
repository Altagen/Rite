/**
 * The snippets library: where a person's commands are run, found and managed.
 *
 * ONE PLACE FOR ALL OF IT (0.3.2). Opened from a pane's button, from the palette or by its
 * chord, and aimed at the pane that was focused: Run types into that pane, ⇉ into every
 * open pane, and the split menu offers the same library for a new pane. With no pane
 * focused, Run is not offered and the rest still is.
 *
 * Grouped by category, searched by name, category or command, and moved between vaults
 * and machines as a file — the library is the person's (see `store/snippets.ts`).
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from '../i18n/i18n';
import { FULL, useSnippets, type Snippet } from '../store/snippets';
import { useServerSession } from '../store/serverSessionStore';
import {
  CATEGORY_MAX,
  COMMAND_MAX,
  NAME_MAX,
  SNIPPETS_MAX,
  categoriesOf,
  exportSnippets,
  groupedSnippets,
  snippetMatches,
} from '../store/snippetsFormat';
import { Backend } from '../utils/backend';
import { saveTextFile } from '../utils/nativeShell';
import { terminalPool } from '../utils/terminalPool';

interface Props {
  /** The pane that opened the library — the target of a plain "Run". None: no Run. */
  sessionId: string | null;
  paneLabel?: string;
  onClose: () => void;
}

/** Non-empty command lines — the units that run one after another. */
const linesOf = (command: string) =>
  command
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

/**
 * Send a snippet to a session: its lines are typed in order, so the shell runs them one
 * after another (like pasting) — no `&&` chaining needed.
 */
async function sendTo(sessionId: string, command: string) {
  const script = `${command.replace(/\n+$/, '')}\n`;
  const bytes = Array.from(new TextEncoder().encode(script));
  await Backend.Terminal.sendTerminalInput(sessionId, bytes).catch(() => {});
}

/** The category filter's two values that are not a category. */
const ALL = '@all';
const NONE = '@none';

const INPUT =
  'w-full rounded border border-border bg-input px-2.5 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-primary';
const BUTTON = 'rounded border border-border px-2 py-0.5 text-xs hover:bg-muted';

export function SnippetsModal({ sessionId, paneLabel, onClose }: Props) {
  const { t } = useTranslation();
  const { snippets, loaded, support, unreadable, load, add, update, remove, importText } =
    useSnippets();
  const signedIn = !!useServerSession((s) => s.userKey);

  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState(ALL);
  // The form: closed, a new snippet, or the id being edited.
  const [editing, setEditing] = useState<'new' | string | null>(null);
  const [name, setName] = useState('');
  const [category, setCategory] = useState('');
  const [command, setCommand] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  // Read on every open: the library can have changed in another window or on another
  // machine, and one request is cheaper than a stale list.
  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const categories = useMemo(() => categoriesOf(snippets), [snippets]);
  const groups = useMemo(() => {
    const shown = snippets.filter(
      (s) =>
        snippetMatches(s, query) &&
        (filter === ALL ||
          (filter === NONE ? !s.category : s.category?.toLowerCase() === filter.toLowerCase())),
    );
    return groupedSnippets(shown);
  }, [snippets, query, filter]);

  const writable = support !== null;

  const openForm = (s: Snippet | null) => {
    setError(null);
    setEditing(s ? s.id : 'new');
    setName(s?.name ?? '');
    setCategory(s?.category ?? (filter !== ALL && filter !== NONE ? filter : ''));
    setCommand(s?.command ?? '');
  };

  const submit = async () => {
    if (!name.trim() || !command.trim()) {
      setError(t('snip.fillAll'));
      return;
    }
    try {
      const input = { name, command, category };
      if (editing === 'new') await add(input);
      else if (editing) await update(editing, input);
      setEditing(null);
      setError(null);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(
        msg === FULL ? t('snip.full', { max: SNIPPETS_MAX }) : t('snip.notSaved', { error: msg }),
      );
    }
  };

  const onRemove = async (id: string) => {
    try {
      await remove(id);
    } catch (e) {
      setNotice(t('snip.notSaved', { error: e instanceof Error ? e.message : String(e) }));
    }
  };

  const onImport = async (file: File) => {
    try {
      const { added, skipped } = await importText(await file.text());
      setNotice(t('snip.imported', { added: String(added), skipped: String(skipped) }));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setNotice(
        msg === 'not-json' || msg === 'not-snippets'
          ? t('snip.importBad')
          : t('snip.notSaved', { error: msg }),
      );
    }
  };

  const onExport = async () => {
    const path = await saveTextFile('rite-snippets.json', exportSnippets(snippets));
    if (path) setNotice(t('snip.exported', { path }));
  };

  const run = (cmd: string) => sessionId && void sendTo(sessionId, cmd);
  const broadcast = (cmd: string) => {
    for (const id of terminalPool.getAllSessionIds()) void sendTo(id, cmd);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('snip.title')}
        className="flex max-h-[85vh] w-full max-w-3xl flex-col overflow-hidden rounded-lg border border-border bg-background shadow-xl"
        onClick={(e) => e.stopPropagation()}
        data-testid="snippets"
      >
        <div className="border-b border-border px-4 py-3">
          <div className="text-sm font-medium">{t('snip.title')}</div>
          <div className="text-xs text-foreground/80" data-testid="what-snippets">
            {t('what.snippets')}
          </div>
          <div className="text-xs text-muted-foreground">
            {sessionId
              ? t('snip.subtitle', { pane: paneLabel ?? t('snip.thisPane') })
              : t('snip.subtitleNoPane')}
          </div>
        </div>

        {loaded && !writable && (
          <p
            className="border-b border-border px-4 py-3 text-sm text-muted-foreground"
            data-testid="snip-unavailable"
          >
            {unreadable ? t('snip.unreadable') : signedIn ? t('snip.noSupport') : t('snip.noVault')}
            {snippets.length > 0 && ` ${t('snip.readOnly')}`}
          </p>
        )}
        {!loaded || (!writable && snippets.length === 0) ? null : (
          <>
            <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2">
              <input
                autoFocus
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t('snip.search')}
                aria-label={t('snip.search')}
                className={`${INPUT} h-8 min-w-[10rem] flex-1 py-1`}
                data-testid="snip-search"
              />
              <select
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                aria-label={t('snip.category')}
                className="h-8 rounded border border-border bg-input px-2 text-sm"
                data-testid="snip-filter"
              >
                <option value={ALL}>{t('snip.allCategories')}</option>
                {categories.map((c) => (
                  <option key={c.toLowerCase()} value={c}>
                    {c}
                  </option>
                ))}
                <option value={NONE}>{t('snip.uncategorised')}</option>
              </select>
              {writable && (
                <>
                  <button
                    type="button"
                    onClick={() => fileRef.current?.click()}
                    className={`${BUTTON} h-8 px-2.5`}
                    data-testid="snip-import"
                  >
                    {t('snip.import')}
                  </button>
                  <input
                    ref={fileRef}
                    type="file"
                    accept=".json,application/json"
                    className="hidden"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      e.target.value = '';
                      if (file) void onImport(file);
                    }}
                    data-testid="snip-import-file"
                  />
                </>
              )}
              <button
                type="button"
                onClick={() => void onExport()}
                disabled={snippets.length === 0}
                className={`${BUTTON} h-8 px-2.5 disabled:opacity-40`}
                data-testid="snip-export"
              >
                {t('snip.export')}
              </button>
              {writable && (
                <button
                  type="button"
                  onClick={() => openForm(null)}
                  className="h-8 rounded bg-primary px-3 text-xs font-medium text-primary-foreground hover:opacity-90"
                  data-testid="snip-new"
                >
                  {t('snip.new')}
                </button>
              )}
            </div>

            {notice && (
              <div
                className="border-b border-border bg-muted/40 px-4 py-1.5 text-xs text-muted-foreground"
                data-testid="snip-notice"
              >
                {notice}
              </div>
            )}

            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
              {editing !== null && (
                <div
                  className="mb-3 flex flex-col gap-2.5 rounded border border-border bg-muted/30 p-3"
                  data-testid="snip-form"
                >
                  <div className="text-xs font-medium">
                    {editing === 'new' ? t('snip.new') : t('snip.editing')}
                  </div>
                  <div className="flex gap-2">
                    <label className="flex flex-1 flex-col gap-1 text-xs">
                      <span className="text-muted-foreground">{t('snip.name')}</span>
                      <input
                        autoFocus
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        maxLength={NAME_MAX}
                        placeholder={t('snip.phName')}
                        className={INPUT}
                      />
                    </label>
                    <label className="flex w-48 flex-col gap-1 text-xs">
                      <span className="text-muted-foreground">{t('snip.category')}</span>
                      <input
                        value={category}
                        onChange={(e) => setCategory(e.target.value)}
                        maxLength={CATEGORY_MAX}
                        placeholder={t('snip.phCategory')}
                        list="snip-categories"
                        className={INPUT}
                      />
                      <datalist id="snip-categories">
                        {categories.map((c) => (
                          <option key={c.toLowerCase()} value={c} />
                        ))}
                      </datalist>
                    </label>
                  </div>
                  <label className="flex flex-col gap-1 text-xs">
                    <span className="text-muted-foreground">
                      {t('snip.command')}{' '}
                      <span className="font-normal">· {t('snip.onePerLine')}</span>
                    </span>
                    <textarea
                      value={command}
                      onChange={(e) => setCommand(e.target.value)}
                      maxLength={COMMAND_MAX}
                      rows={3}
                      spellCheck={false}
                      placeholder={'git pull\nnpm ci\nnpm run build'}
                      className={`${INPUT} min-h-[66px] resize-y font-mono leading-relaxed`}
                    />
                  </label>
                  {error && <p className="text-xs text-red-500">{error}</p>}
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setEditing(null)}
                      className="rounded border border-border px-3 py-1.5 text-sm hover:bg-muted"
                    >
                      {t('snip.cancel')}
                    </button>
                    <button
                      type="button"
                      onClick={() => void submit()}
                      className="rounded bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:opacity-90"
                    >
                      {editing === 'new' ? t('snip.add') : t('snip.save')}
                    </button>
                  </div>
                </div>
              )}

              {snippets.length === 0 ? (
                <p className="text-sm text-muted-foreground" data-testid="snip-empty">
                  {t('snip.empty')}
                </p>
              ) : groups.length === 0 ? (
                <p className="text-sm text-muted-foreground">{t('snip.noMatch')}</p>
              ) : (
                groups.map((g) => (
                  <section key={g.category ?? NONE} className="mb-3">
                    <h3 className="pb-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                      {g.category ?? t('snip.uncategorised')}
                    </h3>
                    <ul className="flex flex-col gap-1.5">
                      {g.snippets.map((s) => {
                        const lines = linesOf(s.command);
                        return (
                          <li
                            key={s.id}
                            className="flex items-center gap-2 rounded border border-border bg-muted/40 px-2.5 py-1.5"
                            data-testid={`snip-row-${s.name}`}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5 text-sm font-medium">
                                <span className="truncate">{s.name}</span>
                                {lines.length > 1 && (
                                  <span className="flex-none rounded border border-border px-1 text-[10px] font-semibold text-primary">
                                    {t('snip.nCmds', { n: lines.length })}
                                  </span>
                                )}
                              </div>
                              <code className="block truncate font-mono text-[11px] text-muted-foreground">
                                {lines[0] ?? ''}
                                {lines.length > 1 && ` +${lines.length - 1}`}
                              </code>
                            </div>
                            {sessionId && (
                              <button
                                type="button"
                                onClick={() => run(s.command)}
                                className={BUTTON}
                                title={t('snip.runHere')}
                              >
                                {t('snip.run')}
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => broadcast(s.command)}
                              className={BUTTON}
                              title={t('snip.broadcast')}
                            >
                              ⇉
                            </button>
                            {writable && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => openForm(s)}
                                  className="rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:text-foreground"
                                  title={t('snip.edit')}
                                >
                                  ✎
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void onRemove(s.id)}
                                  className="rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:text-foreground"
                                  title={t('snip.remove')}
                                >
                                  ✕
                                </button>
                              </>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                ))
              )}
            </div>
          </>
        )}

        <div className="flex justify-end border-t border-border px-4 py-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded border border-border px-3 py-1.5 text-sm hover:bg-muted"
          >
            {t('snip.done')}
          </button>
        </div>
      </div>
    </div>
  );
}
