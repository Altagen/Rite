/**
 * The one way a colour is chosen, anywhere in the application layer: a hex field with a
 * preview, and a short set of suggestions under it.
 *
 * ANY COLOUR, AND A FEW SUGGESTED. The grid of thirty-two pastel circles this replaces
 * offered a palette and nothing else, so a colour outside it could be stored (an import,
 * another client) but not chosen, and it showed as nothing selected. The field takes any
 * `#rrggbb` — typed, pasted, or from Rite's own picker behind the preview (`ColourPicker`) —
 * and the suggestions are a shortcut to eighteen sober ones (`SUGGESTED_SWATCHES`).
 *
 * THE STORED SHAPE DOES NOT MOVE. A colour is `#rrggbb`, lower-case, as before, and the
 * client and the server validate that shape and never a palette. A stored colour that is
 * not suggested shows in the field and the preview, with no square selected.
 *
 * INVALID TEXT IS NEVER EMITTED. A half-typed value stays in the field, marked invalid,
 * and the caller keeps the last good colour; `#` is optional and case is folded.
 */

import { useEffect, useRef, useState } from 'react';
import { useTranslation } from '../i18n/i18n';
import { darkText, normalizeHex } from '../store/labelsFormat';
import { ColourPicker } from './ColourPicker';
import { useHexDraft } from './useHexDraft';

/** The tick's ink on a suggestion: the same two inks, and the same rule, as a label's text. */
const INK = { dark: '#171717', light: '#ffffff' } as const;
const inkOn = (hex: string) => (darkText(hex) ? INK.dark : INK.light);

/** The ring of the chosen square, and the hint on the others. */
const SELECTED = 'ring-2 ring-foreground ring-offset-2 ring-offset-background';
const HOVER =
  'hover:ring-1 hover:ring-foreground/50 hover:ring-offset-1 hover:ring-offset-background';

/** One size per surface, and no third: a dialog's and a form's. */
const SIZE = {
  /** The dialogs — the label row, the mark dialog. */
  small: { square: 'h-5 w-5', preview: 'h-7 w-7', field: 'h-7' },
  /** The machine form and the folder dialogs, which have the room. */
  large: { square: 'h-6 w-6', preview: 'h-8 w-8', field: 'h-8' },
} as const;

export function SwatchGrid({
  palette,
  value,
  onPick,
  onClear,
  testPrefix,
  size = 'small',
}: {
  /** The colours suggested on this surface. Named by the caller, so a reader of that
   *  screen sees WHICH list it offers (`e2e/swatch-palette-check.mjs` holds the pairing). */
  palette: readonly string[];
  /** The colour currently chosen, or undefined for none. */
  value?: string;
  /** Called with a valid `#rrggbb`, lower-case, and nothing else. */
  onPick: (hex: string) => void;
  /** Where "no colour" is allowed: the first square, struck through, marked while none is
   *  set. Absent, the grid offers colours only. */
  onClear?: () => void;
  /** Prefixes every `data-testid`: `<prefix>-hex`, `-preview`, `-picker` (the popover,
   *  and its `-picker-area`, `-picker-hue`, `-picker-hex`, `-picker-done`), `-clear`,
   *  `-grid`, and each suggestion as `<prefix>-<hex without #>`. */
  testPrefix: string;
  size?: keyof typeof SIZE;
}) {
  const { t } = useTranslation();
  const dims = SIZE[size];
  const current = value ? normalizeHex(value) : null;
  const { draft, invalid, onChange } = useHexDraft(current, onPick);
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const previewRef = useRef<HTMLButtonElement>(null);
  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) previewRef.current?.focus();
  };
  // A press outside the preview and its popover closes it, and leaves focus where it went.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [open]);
  // No colour yet: hatched, so the empty preview does not read as a black or white one.
  const previewClass = [
    dims.preview,
    'block shrink-0 cursor-pointer rounded border border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
    current
      ? ''
      : 'bg-[repeating-linear-gradient(45deg,transparent_0_3px,hsl(var(--muted))_3px_6px)]',
  ].join(' ');
  const hexClass = [
    dims.field,
    'w-24 rounded-md border bg-background px-2 font-mono text-sm',
    invalid ? 'border-destructive text-destructive' : 'border-border',
  ].join(' ');

  return (
    <div className="flex w-full flex-col gap-2" data-testid={`${testPrefix}-field`}>
      <div className="flex flex-wrap items-center gap-2">
        {/* The preview opens Rite's own picker, anchored under it (`ColourPicker`). */}
        <span ref={wrapRef} className="relative shrink-0">
          <button
            ref={previewRef}
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-label={t('dlg.colourPicker')}
            title={t('dlg.colourPicker')}
            className={previewClass}
            style={current ? { background: current } : undefined}
            data-testid={`${testPrefix}-preview`}
          />
          {open && (
            <ColourPicker value={current} onPick={onPick} onClose={close} testPrefix={testPrefix} />
          )}
        </span>
        <input
          type="text"
          value={draft}
          spellCheck={false}
          autoComplete="off"
          maxLength={7}
          placeholder="#rrggbb"
          onChange={(e) => onChange(e.target.value)}
          aria-label={t('dlg.colourHex')}
          aria-invalid={invalid || undefined}
          title={invalid ? t('dlg.colourInvalid') : undefined}
          className={hexClass}
          data-testid={`${testPrefix}-hex`}
        />
        {invalid && (
          <span className="text-xs text-destructive" data-testid={`${testPrefix}-invalid`}>
            {t('dlg.colourInvalid')}
          </span>
        )}
      </div>
      {/* Two rows of nine: the palette is written around the wheel, so a family is found
          by where it sits rather than by reading every square. Where a colour is optional,
          "no colour" is the first square, so the grid is ten wide. */}
      <div
        className={`grid w-max gap-1.5 ${onClear ? 'grid-cols-10' : 'grid-cols-9'}`}
        role="group"
        aria-label={t('dlg.colourSuggested')}
        data-testid={`${testPrefix}-grid`}
      >
        {onClear && (
          // An empty square struck through: the same size and ring as a colour, so "none"
          // reads as one of the choices rather than as an action beside them. No tick: the
          // stroke already fills it.
          <button
            type="button"
            onClick={onClear}
            aria-label={t('dlg.colourClear')}
            aria-pressed={!current}
            title={t('dlg.colourClear')}
            data-testid={`${testPrefix}-clear`}
            className={`${dims.square} rounded-[3px] border border-border bg-background bg-[linear-gradient(to_top_right,transparent_calc(50%-1px),hsl(var(--destructive))_calc(50%-1px)_calc(50%+1px),transparent_calc(50%+1px))] ${
              !current ? SELECTED : HOVER
            }`}
          />
        )}
        {palette.map((hex) => {
          const on = current === hex;
          return (
            <button
              key={hex}
              type="button"
              onClick={() => onPick(hex)}
              aria-label={t('dlg.colourAria', { hex })}
              aria-pressed={on}
              title={hex}
              data-testid={`${testPrefix}-${hex.slice(1)}`}
              className={`${dims.square} grid place-items-center rounded-[3px] border border-foreground/15 text-[11px] font-black leading-none ${
                on ? SELECTED : HOVER
              }`}
              style={{ background: hex, color: inkOn(hex) }}
            >
              {/* The ring says which one, and the tick says it again inside the square. */}
              {on ? '✓' : ''}
            </button>
          );
        })}
      </div>
    </div>
  );
}
