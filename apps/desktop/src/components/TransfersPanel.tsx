/**
 * The transfers started from this window: progress, cancel, how each one ended (ADR 0034
 * §8). Shown while there is something to show; a finished line stays until cleared.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from '../i18n/i18n';
import { Transfers } from '../utils/transfers';
import { humanSize, type TransferView } from '../utils/sftpApi';

export function TransfersPanel() {
  const { t } = useTranslation();
  const [views, setViews] = useState<TransferView[]>(Transfers.all());
  useEffect(() => Transfers.subscribe(() => setViews([...Transfers.all()])), []);
  if (views.length === 0) return null;
  const finished = views.some((v) => v.state !== 'running');
  return (
    <div
      data-testid="transfers-panel"
      className="fixed bottom-4 right-4 z-40 w-80 rounded-lg border border-border bg-popover text-sm shadow-xl"
    >
      <div className="flex items-center justify-between border-b border-border px-3 py-1.5">
        <span className="font-medium">{t('files.transfers')}</span>
        {finished && (
          <button
            type="button"
            className="text-xs text-muted-foreground hover:text-foreground"
            onClick={() => Transfers.clearFinished()}
          >
            {t('files.clearFinished')}
          </button>
        )}
      </div>
      <ul className="max-h-64 overflow-auto">
        {views.map((v) => {
          const pct =
            v.total > 0
              ? Math.min(100, Math.round((v.bytes / v.total) * 100))
              : v.state === 'done'
                ? 100
                : 0;
          return (
            <li key={v.id} className="px-3 py-2" data-testid="transfer-row" data-state={v.state}>
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate" title={v.path}>
                  {v.name}
                </span>
                {v.archive && (
                  <span className="rounded bg-muted px-1.5 text-[10px] uppercase tracking-wide text-muted-foreground">
                    {t('files.archiveTag')}
                  </span>
                )}
                {v.moving && (
                  <span className="rounded bg-muted px-1.5 text-[10px] uppercase tracking-wide text-muted-foreground">
                    {t('files.moveTag')}
                  </span>
                )}
                {v.state === 'running' ? (
                  <button
                    type="button"
                    className="text-xs text-muted-foreground hover:text-destructive"
                    onClick={() => void Transfers.cancel(v.id)}
                    data-testid="transfer-cancel"
                  >
                    {t('files.cancel')}
                  </button>
                ) : (
                  <span
                    className={`text-xs ${v.state === 'done' ? 'text-muted-foreground' : 'text-destructive'}`}
                  >
                    {t(`files.state.${v.state}`)}
                  </span>
                )}
              </div>
              <div className="mt-1 h-1.5 w-full overflow-hidden rounded bg-muted">
                {v.total === 0 && v.state === 'running' ? (
                  // An archive's size is known only once it is packed: movement, not a share.
                  <div className="h-full w-1/3 animate-pulse rounded bg-primary" />
                ) : (
                  <div
                    className={`h-full ${v.state === 'failed' ? 'bg-destructive' : 'bg-primary'}`}
                    style={{ width: `${pct}%` }}
                  />
                )}
              </div>
              <div className="mt-0.5 flex justify-between text-xs text-muted-foreground">
                <span>
                  {v.archive
                    ? t('files.archiveSent', { size: humanSize(v.bytes) })
                    : `${humanSize(v.bytes)} / ${humanSize(v.total)}`}
                </span>
                {v.filesTotal > 1 && !v.archive && (
                  <span>{t('files.filesCount', { done: v.filesDone, total: v.filesTotal })}</span>
                )}
              </div>
              {v.error && (
                <div className="mt-0.5 truncate text-xs text-destructive" title={v.error}>
                  {v.error}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
