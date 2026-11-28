/**
 * Asked before a multi-line paste reaches a program that would run it line by line.
 *
 * Only then: a program that turned bracketed paste on (fish, bash 5.1, zsh, Claude Code,
 * an editor) receives the paste as one block and decides itself, so it is never asked
 * about — see `confirmLines` in `utils/terminalClipboard.ts`. What is left is the case that
 * runs each line as it lands: an older shell on a remote machine, `cat`, a REPL.
 *
 * Enter pastes and Escape cancels: the point is a pause in which the lines can be read,
 * not a second gesture for every paste.
 */
import { useEffect, useRef } from 'react';
import { useTranslation } from '../i18n/i18n';

/** Lines shown before the rest is summed up: enough to recognise what was copied. */
const PREVIEW_LINES = 8;

export function PasteConfirm({
  text,
  onPaste,
  onCancel,
}: {
  text: string;
  onPaste: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const pasteRef = useRef<HTMLButtonElement | null>(null);
  const lines = text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n');
  const more = lines.length - PREVIEW_LINES;

  useEffect(() => {
    pasteRef.current?.focus();
  }, []);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
      onClick={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
      onKeyDown={(e) => {
        // Kept from the terminal behind, which would otherwise take the key as typing.
        e.stopPropagation();
        if (e.key === 'Escape') {
          e.preventDefault();
          onCancel();
        }
      }}
    >
      <div
        role="dialog"
        aria-label={t('pasteConfirm.title')}
        className="w-full max-w-lg rounded-xl border border-border bg-card p-4 shadow-2xl"
        data-testid="paste-confirm"
      >
        <h2 className="text-sm font-semibold">{t('pasteConfirm.title')}</h2>
        <p className="mt-1 text-xs text-muted-foreground">
          {t('pasteConfirm.lines', { count: String(lines.length) })}
        </p>
        <pre className="mt-3 max-h-48 overflow-auto rounded border border-border bg-background p-2 font-mono text-xs">
          {lines.slice(0, PREVIEW_LINES).join('\n')}
          {more > 0 && `\n${t('pasteConfirm.more', { count: String(more) })}`}
        </pre>
        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="rounded-md px-3 py-1.5 text-sm text-muted-foreground hover:bg-muted"
            data-testid="paste-cancel"
          >
            {t('pasteConfirm.cancel')}
          </button>
          <button
            ref={pasteRef}
            type="button"
            onClick={onPaste}
            className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90"
            data-testid="paste-go"
          >
            {t('pasteConfirm.go')}
          </button>
        </div>
      </div>
    </div>
  );
}
