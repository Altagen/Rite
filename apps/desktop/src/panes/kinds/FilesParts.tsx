/**
 * The pieces of a files pane that are not the listing: the source picker, the context
 * menu, the permissions editor, the toolbar button (ADR 0034).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from '../../i18n/i18n';
import type { FilesSide } from '../../types/pane';
import { FilesMachines, type PickableMachine } from '../../utils/filesSessions';
import { isNativeShell } from '../../utils/nativeShell';
import { modeString } from '../../utils/sftpApi';

/** The machines of the vault, and this computer on the desktop: a click shows one. */
export function SourceList({
  current,
  onPick,
  autoFocus,
}: {
  current?: string;
  onPick: (side: FilesSide) => void;
  autoFocus?: boolean;
}) {
  const { t } = useTranslation();
  const [machines, setMachines] = useState<PickableMachine[]>(FilesMachines.all());
  const [query, setQuery] = useState('');
  useEffect(() => FilesMachines.subscribe(() => setMachines(FilesMachines.all())), []);

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const hit = (m: PickableMachine) =>
      !q ||
      `${m.name} ${m.username}@${m.hostname} ${m.collectionName ?? ''}`.toLowerCase().includes(q);
    const by = new Map<string, PickableMachine[]>();
    for (const m of machines.filter(hit)) {
      const key = m.collectionName ?? '';
      by.set(key, [...(by.get(key) ?? []), m]);
    }
    return [...by.entries()];
  }, [machines, query]);
  const showLocal =
    isNativeShell() &&
    (!query.trim() || t('files.thisComputer').toLowerCase().includes(query.trim().toLowerCase()));

  return (
    <div className="flex min-h-0 flex-col" data-testid="files-sources">
      <div className="p-2">
        <input
          autoFocus={autoFocus}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('files.searchSources')}
          aria-label={t('files.searchSources')}
          data-testid="files-source-search"
          className="w-full rounded-md border border-border bg-background px-2 py-1 text-sm"
          onKeyDown={(e) => {
            if (e.key !== 'Enter') return;
            const first = groups[0]?.[1][0];
            if (first)
              onPick({ kind: 'remote', connectionId: first.id, connectionName: first.name });
            else if (showLocal) onPick({ kind: 'local' });
          }}
        />
      </div>
      <div className="min-h-0 flex-1 overflow-auto pb-2">
        {showLocal && (
          <SourceRow
            label={t('files.thisComputer')}
            detail={t('files.thisComputerDetail')}
            active={current === 'local'}
            onClick={() => onPick({ kind: 'local' })}
            local
          />
        )}
        {groups.map(([collection, list]) => (
          <div key={collection}>
            {collection && (
              <div className="px-3 pb-0.5 pt-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                {collection}
              </div>
            )}
            {list.map((m) => (
              <SourceRow
                key={m.id}
                label={m.name}
                detail={`${m.username}@${m.hostname}${m.port !== 22 ? `:${m.port}` : ''}`}
                color={m.color}
                active={current === `remote:${m.id}`}
                onClick={() =>
                  onPick({ kind: 'remote', connectionId: m.id, connectionName: m.name })
                }
              />
            ))}
          </div>
        ))}
        {groups.length === 0 && !showLocal && (
          <p className="px-3 py-2 text-muted-foreground">
            {machines.length === 0 ? t('files.noMachines') : t('files.noMatch')}
          </p>
        )}
      </div>
    </div>
  );
}

function SourceRow({
  label,
  detail,
  color,
  active,
  local,
  onClick,
}: {
  label: string;
  detail: string;
  color?: string | null;
  active?: boolean;
  local?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid="files-source"
      data-name={label}
      className={`flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-muted ${active ? 'bg-primary/10' : ''}`}
    >
      <SideIcon local={local} color={color} />
      <span className="min-w-0 flex-1">
        <span className="block truncate">{label}</span>
        <span className="block truncate text-xs text-muted-foreground">{detail}</span>
      </span>
    </button>
  );
}

export function SideIcon({ local, color }: { local?: boolean; color?: string | null }) {
  return (
    <svg
      className="h-4 w-4 flex-none"
      viewBox="0 0 24 24"
      fill="none"
      stroke={color ?? 'currentColor'}
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={color ? undefined : { opacity: 0.7 }}
    >
      {local ? (
        <path d="M4 5h16v11H4zM2 19h20" />
      ) : (
        <>
          <rect x="3" y="4" width="18" height="7" rx="1.5" />
          <rect x="3" y="13" width="18" height="7" rx="1.5" />
          <path d="M7 7.5h.01M7 16.5h.01" />
        </>
      )}
    </svg>
  );
}

/** One action of a context menu; `null` draws a separator. */
export type MenuItem = {
  label: string;
  onClick: () => void;
  danger?: boolean;
  disabled?: boolean;
  shortcut?: string;
  testId?: string;
} | null;

/** A right-click menu at a point in the pane; closes on a click elsewhere or Escape. */
export function ContextMenu({
  x,
  y,
  items,
  onClose,
}: {
  x: number;
  y: number;
  items: MenuItem[];
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x, y });
  useEffect(() => {
    const el = ref.current;
    const parent = el?.offsetParent as HTMLElement | null;
    if (!el || !parent) return;
    // Keep it inside the pane: flip left or up when it would spill over.
    const nx = Math.max(4, Math.min(x, parent.clientWidth - el.offsetWidth - 4));
    const ny = y + el.offsetHeight > parent.clientHeight - 4 ? Math.max(4, y - el.offsetHeight) : y;
    setPos({ x: nx, y: ny });
  }, [x, y]);
  useEffect(() => {
    const down = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('mousedown', down, true);
    window.addEventListener('keydown', key, true);
    return () => {
      window.removeEventListener('mousedown', down, true);
      window.removeEventListener('keydown', key, true);
    };
  }, [onClose]);
  return (
    <div
      ref={ref}
      role="menu"
      data-testid="files-menu"
      className="absolute z-30 min-w-[13rem] rounded-md border border-border bg-popover py-1 text-sm shadow-xl"
      style={{ left: pos.x, top: pos.y }}
    >
      {items.map((item, i) =>
        item === null ? (
          <div key={`sep-${i}`} className="my-1 border-t border-border" />
        ) : (
          <button
            key={item.label}
            type="button"
            role="menuitem"
            disabled={item.disabled}
            data-testid={item.testId}
            onClick={() => {
              onClose();
              item.onClick();
            }}
            className={`flex w-full items-center gap-4 px-3 py-1 text-left hover:bg-muted disabled:opacity-40 disabled:hover:bg-transparent ${item.danger ? 'text-destructive' : ''}`}
          >
            <span className="flex-1 truncate">{item.label}</span>
            {item.shortcut && (
              <span className="text-xs text-muted-foreground">{item.shortcut}</span>
            )}
          </button>
        ),
      )}
    </div>
  );
}

const WHO = ['owner', 'group', 'others'] as const;
const WHAT = [
  ['read', 4],
  ['write', 2],
  ['exec', 1],
] as const;

/** Edit permission bits: a grid of read / write / execute, and the octal it makes. */
export function PermissionsEditor({
  name,
  mode,
  onApply,
  onCancel,
}: {
  name: string;
  mode: number;
  onApply: (mode: number) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const [bits, setBits] = useState(mode & 0o777);
  const [octal, setOctal] = useState((mode & 0o777).toString(8).padStart(3, '0'));
  const set = (next: number) => {
    setBits(next);
    setOctal(next.toString(8).padStart(3, '0'));
  };
  return (
    <form
      data-testid="files-permissions"
      className="border-b border-border px-2 py-2 text-xs"
      onSubmit={(e) => {
        e.preventDefault();
        onApply(bits);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onCancel();
      }}
    >
      <div className="mb-1.5 truncate font-medium">{t('files.permissionsOf', { name })}</div>
      <div className="flex flex-wrap items-center gap-4">
        <table>
          <thead>
            <tr className="text-muted-foreground">
              <th />
              {WHAT.map(([w]) => (
                <th key={w} className="px-2 font-normal">
                  {t(`files.perm.${w}`)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {WHO.map((who, row) => (
              <tr key={who}>
                <td className="pr-2 text-muted-foreground">{t(`files.perm.${who}`)}</td>
                {WHAT.map(([w, v]) => {
                  const bit = v << ((2 - row) * 3);
                  return (
                    <td key={w} className="px-2 text-center">
                      <input
                        type="checkbox"
                        aria-label={`${t(`files.perm.${who}`)} ${t(`files.perm.${w}`)}`}
                        checked={(bits & bit) !== 0}
                        onChange={(e) => set(e.target.checked ? bits | bit : bits & ~bit)}
                      />
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
        <label className="flex items-center gap-1.5">
          <span className="text-muted-foreground">{t('files.perm.octal')}</span>
          <input
            value={octal}
            data-testid="files-permissions-octal"
            onChange={(e) => {
              const v = e.target.value.replace(/[^0-7]/g, '').slice(0, 3);
              setOctal(v);
              if (v.length === 3) setBits(parseInt(v, 8));
            }}
            className="w-14 rounded border border-border bg-background px-1.5 py-0.5 font-mono"
          />
        </label>
        <span className="font-mono text-muted-foreground">{modeString(bits)}</span>
        <span className="flex-1" />
        <button type="button" className="rounded px-2 py-0.5 hover:bg-muted" onClick={onCancel}>
          {t('files.cancel')}
        </button>
        <button
          type="submit"
          className="rounded bg-primary px-2 py-0.5 text-primary-foreground hover:opacity-90"
        >
          {t('files.apply')}
        </button>
      </div>
    </form>
  );
}

/**
 * A button of the pane: an icon, its name beside it when there is room (`text`), and a
 * label that shows at once on hover when there is not — the browser's own tooltip takes
 * a second, which is too long to learn a toolbar by.
 */
export function ToolButton({
  label,
  onClick,
  active,
  disabled,
  danger,
  text,
  tipEnd,
  testId,
  children,
}: {
  label: string;
  onClick: () => void;
  active?: boolean;
  disabled?: boolean;
  danger?: boolean;
  /** Shown beside the icon: the pane is wide enough to name its actions. */
  text?: string;
  /** The hover label hangs from the right edge: a button at the end of a bar. */
  tipEnd?: boolean;
  testId?: string;
  children: React.ReactNode;
}) {
  const tone = active
    ? 'text-primary bg-primary/10'
    : danger
      ? 'text-destructive/90 hover:text-destructive hover:bg-destructive/10'
      : 'text-foreground/80 hover:text-foreground hover:bg-muted';
  const className = [
    'group relative flex flex-none items-center gap-1.5 rounded-md text-xs font-medium',
    'disabled:opacity-30 disabled:hover:bg-transparent',
    text ? 'px-2 py-1' : 'p-1.5',
    tone,
  ].join(' ');
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      disabled={disabled}
      data-testid={testId}
      className={className}
    >
      <svg
        className="h-4 w-4 flex-none"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {children}
      </svg>
      {text && <span className="whitespace-nowrap">{text}</span>}
      {!text && !disabled && (
        <span
          role="tooltip"
          className={`pointer-events-none absolute top-full z-40 mt-1 whitespace-nowrap rounded-md border border-border bg-popover px-2 py-1 text-xs font-normal text-popover-foreground opacity-0 shadow-lg transition-opacity delay-150 group-hover:opacity-100 ${tipEnd ? 'right-0' : 'left-1/2 -translate-x-1/2'}`}
        >
          {label}
        </span>
      )}
    </button>
  );
}

export function EntryIcon({ dir, link }: { dir: boolean; link: boolean }) {
  return (
    <svg
      className={`mr-1.5 inline-block h-4 w-4 flex-none align-[-3px] ${dir ? 'text-primary' : 'text-muted-foreground'}`}
      viewBox="0 0 24 24"
      fill={dir ? 'currentColor' : 'none'}
      fillOpacity={dir ? 0.25 : undefined}
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinejoin="round"
    >
      {dir ? (
        <path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z" />
      ) : (
        <path d="M6 3h8l4 4v14H6zM14 3v4h4" />
      )}
      {link && <path d="M10 15l4-4M11 11h3v3" strokeLinecap="round" fill="none" />}
    </svg>
  );
}
