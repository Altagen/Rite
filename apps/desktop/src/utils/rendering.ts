/**
 * Compatible rendering: the desktop shell on Linux started without WebKitGTK's DMA-BUF
 * renderer (`WEBKIT_DISABLE_DMABUF_RENDERER=1`), for a window that stops repainting on
 * some multi-monitor setups. The shell decides at start from `device.json`, so a change
 * applies at the next launch; see `apps/desktop/shell/src/rendering.rs`.
 */

import { deviceStore } from './deviceStore';

/** The `device.json` key the shell reads at start. Keep in step with `rendering::PREF_KEY`. */
export const COMPATIBLE_RENDERING_KEY = 'rite.compatible-rendering';

/** This run's state as the shell injected it; `undefined` where the switch is not offered. */
export function renderingState(): RiteRendering | undefined {
  if (typeof window === 'undefined') return undefined;
  const r = window.__RITE_RENDERING__;
  return r && typeof r === 'object' ? r : undefined;
}

/** The saved switch, which the next launch reads. */
export function compatibleRenderingSaved(): boolean {
  return deviceStore.getItem(COMPATIBLE_RENDERING_KEY) === 'true';
}

export function saveCompatibleRendering(on: boolean): void {
  if (on) deviceStore.setItem(COMPATIBLE_RENDERING_KEY, 'true');
  else deviceStore.removeItem(COMPATIBLE_RENDERING_KEY);
}
