/**
 * What the admin console says about client compatibility (ADR 0008).
 *
 * A banner only when THIS release raised the oldest client a server accepts — the one
 * moment an administrator has something to tell their users — dismissed per device. The
 * rest of the time, one quiet line in the instance panel. A banner that is always there
 * stops being read.
 */

import { useEffect, useState } from 'react';
import { useTranslation } from '../i18n/i18n';
import { Backend, type Capabilities } from '../utils/backend';
import { deviceStore } from '../utils/deviceStore';

const SEEN_KEY = 'rite-admin-min-client-seen';

function useCapabilities(): Capabilities | null {
  const [caps, setCaps] = useState<Capabilities | null>(null);
  useEffect(() => {
    let live = true;
    Backend.Server.capabilities()
      .then((c) => live && setCaps(c))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return caps;
}

/** The banner, at the top of the console. */
export function AdminCompatBanner() {
  const { t } = useTranslation();
  const caps = useCapabilities();
  const [seen, setSeen] = useState(() => deviceStore.getItem(SEEN_KEY));
  if (!caps || caps.minClientSince !== caps.version || seen === caps.version) return null;
  return (
    <div
      role="status"
      className="mb-5 flex items-start justify-between gap-3 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm"
      data-testid="admin-compat-banner"
    >
      <span>{t('compat.adminRaised', { min: caps.minClient, version: caps.version })}</span>
      <button
        type="button"
        onClick={() => {
          deviceStore.setItem(SEEN_KEY, caps.version);
          setSeen(caps.version);
        }}
        className="shrink-0 rounded px-1.5 text-muted-foreground hover:bg-muted"
        aria-label={t('compat.dismiss')}
        title={t('compat.dismiss')}
      >
        ×
      </button>
    </div>
  );
}

/** The quiet line, in the instance panel. */
export function AdminCompatLine() {
  const { t } = useTranslation();
  const caps = useCapabilities();
  if (!caps) return null;
  return (
    <p className="text-xs text-muted-foreground" data-testid="admin-compat-line">
      {t('compat.adminLine', { min: caps.minClient, api: String(caps.apiVersion) })}
    </p>
  );
}
