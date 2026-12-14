/**
 * Hue, saturation and value, to and from the stored `#rrggbb`.
 *
 * The in-app colour picker (`components/ColourPicker.tsx`) works in HSV because its two
 * controls are HSV: a hue strip, and a square of saturation across by value down. What it
 * emits is the stored shape, lower-case `#rrggbb`, and nothing else.
 *
 * A GREY HAS NO HUE, so `hexToHsv` takes the one to keep: dragging the square down to
 * black and back up must not snap the strip to red. The picker passes its current hue.
 *
 * Imports NOTHING, so a node check loads these functions rather than a copy of them.
 */

export interface Hsv {
  /** Degrees, 0 inclusive to 360 exclusive. */
  h: number;
  /** 0 to 1. */
  s: number;
  /** 0 to 1. */
  v: number;
}

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

/** The hue wrapped into [0, 360). */
export function wrapHue(h: number): number {
  const w = h % 360;
  return w < 0 ? w + 360 : w;
}

/** A `#rrggbb` (either case, `#` required) as three 0–255 channels, or null. */
export function hexToRgb(hex: string): [number, number, number] | null {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) return null;
  return [Number.parseInt(m[1], 16), Number.parseInt(m[2], 16), Number.parseInt(m[3], 16)];
}

/** Three channels, rounded and clamped to 0–255, as lower-case `#rrggbb`. */
export function rgbToHex(r: number, g: number, b: number): string {
  const part = (c: number) =>
    Math.round(Math.min(255, Math.max(0, c)))
      .toString(16)
      .padStart(2, '0');
  return `#${part(r)}${part(g)}${part(b)}`;
}

/** Channels 0–255 to HSV. A grey (no chroma) takes `fallbackHue`. */
export function rgbToHsv(r: number, g: number, b: number, fallbackHue = 0): Hsv {
  const [rn, gn, bn] = [r / 255, g / 255, b / 255];
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = fallbackHue;
  if (d > 0) {
    if (max === rn) h = 60 * (((gn - bn) / d) % 6);
    else if (max === gn) h = 60 * ((bn - rn) / d + 2);
    else h = 60 * ((rn - gn) / d + 4);
  }
  // Black has no saturation either: keep it at 0 rather than dividing by nothing.
  return { h: wrapHue(h), s: max === 0 ? 0 : d / max, v: max };
}

/** HSV to channels 0–255, unrounded. */
export function hsvToRgb({ h, s, v }: Hsv): [number, number, number] {
  const sat = clamp01(s);
  const val = clamp01(v);
  const k = (n: number) => (n + wrapHue(h) / 60) % 6;
  const f = (n: number) => val - val * sat * Math.max(0, Math.min(k(n), 4 - k(n), 1));
  return [f(5) * 255, f(3) * 255, f(1) * 255];
}

/** HSV to the stored shape: lower-case `#rrggbb`. */
export function hsvToHex(hsv: Hsv): string {
  const [r, g, b] = hsvToRgb(hsv);
  return rgbToHex(r, g, b);
}

/** A `#rrggbb` to HSV, or null. A grey keeps `fallbackHue`. */
export function hexToHsv(hex: string, fallbackHue = 0): Hsv | null {
  const rgb = hexToRgb(hex);
  return rgb ? rgbToHsv(rgb[0], rgb[1], rgb[2], fallbackHue) : null;
}
