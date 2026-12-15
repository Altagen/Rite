/**
 * The colour picker behind a `SwatchGrid` preview: a popover drawn by Rite, in its theme.
 *
 * NOT THE PLATFORM'S. A native colour input opens the desktop's own dialog — in
 * the WebKitGTK shell the GTK chooser, with the system's colours and buttons — so the one
 * control that is about colour was the one that ignored the theme. This one is the same in
 * every theme and in the browser.
 *
 * HSV, BECAUSE THE CONTROLS ARE HSV: a square of saturation across by value down, over the
 * current hue, and a hue strip under it. The state is HSV and not the hex, so a grey or
 * black keeps the hue it was dragged from (`store/colourMath.ts`). What leaves is the
 * stored shape, lower-case `#rrggbb`, on every change — the callers store on their save.
 *
 * Pointer: press anywhere on the square or the strip and drag; the pointer is captured, so
 * the drag continues outside them. Keyboard: arrows move by 1 (Shift: 10), Home and End
 * take the hue to its ends. Escape, Enter, Done and a click outside close it; the first
 * three return focus to the preview.
 */

import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, PointerEvent } from 'react';
import { useTranslation } from '../i18n/i18n';
import { hexToHsv, hsvToHex, type Hsv } from '../store/colourMath';
import { useHexDraft } from './useHexDraft';

/** Where the picker opens on a colourless field: a mid blue, so the square is not grey. */
const START: Hsv = { h: 210, s: 0.6, v: 0.7 };

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

const KNOB =
  'pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_0_0_1px_rgb(0_0_0/0.45)]';
const FOCUS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

export function ColourPicker({
  value,
  onPick,
  onClose,
  testPrefix,
}: {
  /** The colour chosen, `#rrggbb` lower-case, or null for none yet. */
  value: string | null;
  onPick: (hex: string) => void;
  /** `refocus`: give focus back to the preview (a key or Done, not a click elsewhere). */
  onClose: (refocus: boolean) => void;
  testPrefix: string;
}) {
  const { t } = useTranslation();
  const [hsv, setHsv] = useState<Hsv>(() => (value && hexToHsv(value)) || START);
  // What it was when opened: the left half of the comparison, and a way back to it.
  const [before] = useState(value);
  // Follow a colour set from outside (the field beside the preview, a suggestion), keeping
  // the hue when the new one is a grey.
  const [seen, setSeen] = useState(value);
  if (seen !== value) {
    setSeen(value);
    if (value && value !== hsvToHex(hsv)) setHsv(hexToHsv(value, hsv.h) ?? hsv);
  }
  const hex = hsvToHex(hsv);
  const field = useHexDraft(value, onPick);
  const areaRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  // Focus lands on the square, and the popover scrolls into view inside whatever dialog
  // holds it — a label row low in a list would otherwise open below the fold.
  useEffect(() => {
    areaRef.current?.focus({ preventScroll: true });
    rootRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, []);

  const set = (next: Hsv) => {
    setHsv(next);
    const out = hsvToHex(next);
    if (out !== value) onPick(out);
  };

  /** A pointer press or drag on the square or the strip, read against its box. */
  const track = (read: (x: number, y: number) => Hsv) => (e: PointerEvent<HTMLDivElement>) => {
    if (e.type === 'pointermove' && !e.currentTarget.hasPointerCapture(e.pointerId)) return;
    if (e.type === 'pointerdown') {
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      e.currentTarget.focus();
    }
    const r = e.currentTarget.getBoundingClientRect();
    set(
      read(
        clamp((e.clientX - r.left) / r.width, 0, 1),
        clamp((e.clientY - r.top) / r.height, 0, 1),
      ),
    );
  };
  const onArea = track((x, y) => ({ h: hsv.h, s: x, v: 1 - y }));
  const onHue = track((x) => ({ ...hsv, h: Math.min(359, x * 360) }));

  const areaKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 0.1 : 0.01;
    const moves: Record<string, [number, number]> = {
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
      ArrowUp: [0, step],
      ArrowDown: [0, -step],
    };
    const m = moves[e.key];
    if (!m) return;
    e.preventDefault();
    set({ h: hsv.h, s: clamp(hsv.s + m[0], 0, 1), v: clamp(hsv.v + m[1], 0, 1) });
  };
  const hueKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 10 : 1;
    const to: Record<string, number> = {
      ArrowLeft: hsv.h - step,
      ArrowDown: hsv.h - step,
      ArrowRight: hsv.h + step,
      ArrowUp: hsv.h + step,
      PageDown: hsv.h - 10,
      PageUp: hsv.h + 10,
      Home: 0,
      End: 359,
    };
    if (!(e.key in to)) return;
    e.preventDefault();
    set({ ...hsv, h: clamp(to[e.key], 0, 359) });
  };

  // Escape and Enter stop HERE: the dialogs under this listen on `document` and would
  // close themselves — or submit their form — on the same key.
  const rootKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Escape' && e.key !== 'Enter') return;
    if (e.key === 'Enter' && e.target instanceof HTMLButtonElement) return;
    e.preventDefault();
    e.stopPropagation();
    onClose(true);
  };

  const sPct = Math.round(hsv.s * 100);
  const vPct = Math.round(hsv.v * 100);
  // Per-element data no stylesheet can hold: the hue under the square, the two knobs'
  // positions, and the two colours compared. Read by the classes below as variables.
  const vars = {
    '--pick-h': hsv.h,
    '--pick-x': `${hsv.s * 100}%`,
    '--pick-y': `${(1 - hsv.v) * 100}%`,
    '--pick-hx': `${(hsv.h / 360) * 100}%`,
    '--pick-now': hex,
    '--pick-before': before ?? 'transparent',
  } as CSSProperties;

  return (
    <div
      ref={rootRef}
      role="dialog"
      aria-label={t('dlg.colourPicker')}
      tabIndex={-1}
      onKeyDown={rootKey}
      style={vars}
      className="absolute left-0 top-full z-50 mt-1 flex w-56 flex-col gap-2 rounded-md border border-border bg-popover p-2 text-popover-foreground shadow-lg outline-none"
      data-testid={`${testPrefix}-picker`}
    >
      <div
        ref={areaRef}
        role="slider"
        tabIndex={0}
        aria-label={t('dlg.colourArea')}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={sPct}
        aria-valuetext={t('dlg.colourAreaValue', { s: sPct, v: vPct })}
        onPointerDown={onArea}
        onPointerMove={onArea}
        onKeyDown={areaKey}
        className={`relative h-32 w-full cursor-crosshair touch-none rounded bg-[hsl(var(--pick-h)_100%_50%)] ${FOCUS}`}
        data-testid={`${testPrefix}-picker-area`}
      >
        <div className="pointer-events-none absolute inset-0 rounded bg-[linear-gradient(to_right,white,transparent)]" />
        <div className="pointer-events-none absolute inset-0 rounded bg-[linear-gradient(to_top,black,transparent)]" />
        <div className={`${KNOB} left-(--pick-x) top-(--pick-y) h-3.5 w-3.5 bg-(--pick-now)`} />
      </div>
      <div
        role="slider"
        tabIndex={0}
        aria-label={t('dlg.colourHue')}
        aria-valuemin={0}
        aria-valuemax={359}
        aria-valuenow={Math.round(hsv.h)}
        onPointerDown={onHue}
        onPointerMove={onHue}
        onKeyDown={hueKey}
        className={`relative mx-1.5 h-3 cursor-pointer touch-none rounded-full bg-[linear-gradient(to_right,red,yellow,lime,cyan,blue,magenta,red)] ${FOCUS}`}
        data-testid={`${testPrefix}-picker-hue`}
      >
        <div
          className={`${KNOB} left-(--pick-hx) top-1/2 h-4 w-4 bg-[hsl(var(--pick-h)_100%_50%)]`}
        />
      </div>
      <div className="flex items-center gap-2">
        {/* Before and now, side by side; the left half takes the colour back. */}
        <div className="flex h-7 w-12 shrink-0 overflow-hidden rounded border border-border">
          <button
            type="button"
            disabled={!before || before === value}
            onClick={() => before && set(hexToHsv(before, hsv.h) ?? hsv)}
            aria-label={t('dlg.colourBefore')}
            title={t('dlg.colourBefore')}
            className={`h-full w-1/2 bg-(--pick-before) disabled:cursor-default ${
              before
                ? ''
                : 'bg-[repeating-linear-gradient(45deg,transparent_0_3px,hsl(var(--muted))_3px_6px)]'
            }`}
            data-testid={`${testPrefix}-picker-before`}
          />
          <span className="h-full w-1/2 bg-(--pick-now)" data-testid={`${testPrefix}-picker-now`} />
        </div>
        <input
          type="text"
          value={field.draft}
          spellCheck={false}
          autoComplete="off"
          maxLength={7}
          placeholder="#rrggbb"
          onChange={(e) => field.onChange(e.target.value)}
          aria-label={t('dlg.colourHex')}
          aria-invalid={field.invalid || undefined}
          className={`h-7 min-w-0 flex-1 rounded-md border bg-background px-2 font-mono text-sm ${
            field.invalid ? 'border-destructive text-destructive' : 'border-border'
          }`}
          data-testid={`${testPrefix}-picker-hex`}
        />
        <button
          type="button"
          onClick={() => onClose(true)}
          className="h-7 rounded-md border border-border px-2 text-xs hover:bg-muted"
          data-testid={`${testPrefix}-picker-done`}
        >
          {t('dlg.colourDone')}
        </button>
      </div>
    </div>
  );
}
