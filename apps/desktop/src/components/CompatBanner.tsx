/**
 * The version check of ADR 0008, on a desktop window attached to a remote server.
 *
 * Informative and dismissible: the session may still work, and the banner says which side
 * to update. A same-API server that is merely older shows nothing — its missing features
 * are detected one by one, which is the normal case.
 */

import { useEffect, useState } from 'react';
import { useTranslation } from '../i18n/i18n';
import { Backend, BackendContext } from '../utils/backend';
import { isNativeShell } from '../utils/nativeShell';
import { apiCompat, type Compat } from '../utils/apiCompat';

export function CompatBanner() {
  const { t } = useTranslation();
  const [compat, setCompat] = useState<Compat | null>(null);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    if (!isNativeShell()) return;
    let live = true;
    void (async () => {
      try {
        const ctx = await BackendContext.get();
        if (ctx.active === 'local') return;
        const caps = await Backend.Server.capabilities();
        if (live) setCompat(apiCompat(caps, __RITE_VERSION__));
      } catch {
        // No answer is not an incompatibility: the connection screens handle it.
      }
    })();
    return () => {
      live = false;
    };
  }, []);

  if (!compat || compat.kind === 'ok' || dismissed) return null;
  const text =
    compat.kind === 'clientOld'
      ? t('compat.clientOld', { min: compat.minClient, version: __RITE_VERSION__ })
      : t('compat.serverApiOld', {
          server: String(compat.serverApi),
          client: String(compat.clientApi),
        });
  return (
    <div
      role="status"
      className="fixed inset-x-0 top-0 z-[90] flex items-center justify-center gap-3 border-b border-amber-500/40 bg-amber-500/10 px-4 py-1.5 text-xs"
      data-testid="compat-banner"
      data-kind={compat.kind}
    >
      <span>{text}</span>
      <button
        type="button"
        onClick={() => setDismissed(true)}
        className="rounded px-1.5 text-muted-foreground hover:bg-muted"
        aria-label={t('compat.dismiss')}
        title={t('compat.dismiss')}
      >
        ×
      </button>
    </div>
  );
}
