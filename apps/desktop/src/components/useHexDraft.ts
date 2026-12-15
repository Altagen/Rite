/**
 * The text of a hex field, kept apart from the colour it names.
 *
 * Shared by `SwatchGrid`'s field and the one inside `ColourPicker`, so both validate the
 * same way: `#` optional, case folded, and a half-typed value stays in the field, marked
 * invalid, while the caller keeps the last good colour.
 */

import { useState } from 'react';
import { normalizeHex } from '../store/labelsFormat';

export function useHexDraft(current: string | null, onPick: (hex: string) => void) {
  const [draft, setDraft] = useState(current ?? '');
  // Follow a value set from outside (a suggestion, the picker, a clear), but leave the
  // text alone while it already says that colour — `ABC123` typed stays as typed.
  // Adjusted during render rather than in an effect, so the field never paints stale.
  const [seen, setSeen] = useState(current);
  if (seen !== current) {
    setSeen(current);
    if (normalizeHex(draft) !== current) setDraft(current ?? '');
  }
  const invalid = draft.trim() !== '' && normalizeHex(draft) === null;
  const onChange = (text: string) => {
    setDraft(text);
    const hex = normalizeHex(text);
    if (hex && hex !== current) onPick(hex);
  };
  return { draft, invalid, onChange };
}
