/**
 * The user's collection manager at the `/collections` route (ADR 0016) — the
 * collections I'm a member of, opened from the app bar. A page under that bar (tabs +
 * the master-detail CollectionsPanel: rail on the left, editor on the right).
 */

import { useState } from 'react';
import { CollectionsPanel } from './CollectionsPanel';
import { DiscoverPanel } from './DiscoverPanel';
import { useTranslation } from '../i18n/i18n';

export function CollectionsDashboard() {
  const { t } = useTranslation();
  const [tab, setTab] = useState<'mine' | 'discover'>('mine');
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <nav className="flex gap-1 border-b border-border bg-input px-4 pt-1.5">
        {(['mine', 'discover'] as const).map((tb) => (
          <button
            key={tb}
            onClick={() => setTab(tb)}
            className={`border-b-2 px-3.5 py-2 text-sm font-semibold transition ${
              tab === tb
                ? 'border-primary text-foreground'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            }`}
          >
            {tb === 'mine' ? t('coll.mine') : t('coll.discover')}
          </button>
        ))}
      </nav>
      {tab === 'mine' ? <CollectionsPanel /> : <DiscoverPanel />}
    </div>
  );
}
