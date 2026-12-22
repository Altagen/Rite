/**
 * Name the arrangement on screen, and write it into the layouts document as one more layout.
 *
 * The writing is the caller's (`Workspace`, through `useLayouts().addLayout`, the same save
 * the editor uses), so this only asks the two questions a layout needs answered: what it is
 * called, and whether it holds the current tab or every tab. It says where it will be
 * written, because the document may be a file on this computer or the account's sealed copy
 * (ADR 0027), and it says what happens to Quick SSH panes, which no layout can name.
 */

import { useState } from 'react';
import { useTranslation } from '../i18n/i18n';

interface Props {
  /** The active tab's name, offered as the layout's. */
  initialName: string;
  /** How many tabs could be saved: the choice is offered only when there are several. */
  tabCount: number;
  /** Quick SSH panes in the current tab, or in every tab. */
  quickCount: (everyTab: boolean) => number;
  /** The document is the account's sealed copy (ADR 0027), not a file here. */
  onAccount: boolean;
  /** The file it is written to, when the instance says. */
  path: string | null;
  onSave: (name: string, everyTab: boolean) => Promise<void>;
  onClose: () => void;
}

export function SaveLayoutDialog({
  initialName,
  tabCount,
  quickCount,
  onAccount,
  path,
  onSave,
  onClose,
}: Props) {
  const { t } = useTranslation();
  const [name, setName] = useState(initialName);
  const [everyTab, setEveryTab] = useState(false);
  const [busy, setBusy] = useState(false);
  const quick = quickCount(everyTab);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    try {
      await onSave(name.trim(), everyTab);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-label={t('layouts.saveTitle')}
        onSubmit={submit}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onClose();
        }}
        className="w-full max-w-sm rounded-lg border border-border bg-card p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
        data-testid="save-layout"
      >
        <h3 className="mb-3 text-lg font-semibold">{t('layouts.saveTitle')}</h3>

        <label htmlFor="save-layout-name" className="mb-1 block text-sm font-medium">
          {t('dlg.name')}
        </label>
        <input
          id="save-layout-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          autoFocus
          className="mb-3 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
          disabled={busy}
          data-testid="save-layout-name"
        />

        {tabCount > 1 && (
          <label className="mb-3 flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={everyTab}
              onChange={(e) => setEveryTab(e.target.checked)}
              disabled={busy}
              data-testid="save-layout-every-tab"
            />
            {t('layouts.saveEveryTab', { count: tabCount })}
          </label>
        )}

        {quick > 0 && (
          <p className="mb-2 text-xs text-amber-500" data-testid="save-layout-quick">
            {t('layouts.saveQuick')}
          </p>
        )}
        {(onAccount || path) && (
          <p className="mb-4 break-all text-xs text-muted-foreground">
            {onAccount ? t('layouts.saveToAccount') : t('layouts.saveToFile', { path: path ?? '' })}
          </p>
        )}

        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-border px-4 py-2 text-sm hover:bg-muted"
          >
            {t('dlg.cancel')}
          </button>
          <button
            type="submit"
            disabled={busy || !name.trim()}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            data-testid="save-layout-submit"
          >
            {t('dlg.save')}
          </button>
        </div>
      </form>
    </div>
  );
}
