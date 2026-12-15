/**
 * Terminal Pool
 *
 * Manages xterm.js instances independently of React component lifecycle
 * This allows terminals to persist when React remounts components during pane reorganization
 */

import { deviceStore } from '../utils/deviceStore';
import { useLayouts } from '../store/layouts';
import type { TerminalSection } from '../store/layoutsFormat';
import { Terminal as XTerm, IDisposable, ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { SearchAddon } from '@xterm/addon-search';
import {
  captureTerminalDiagnostic,
  formatTerminalDiagnostic,
  TERMINAL_DIAG_PREF,
} from './terminalDiagnostics';

// Terminal colour themes — a client-side display preference (localStorage, per
// browser). "dark" matches the design mock (bluish black + periwinkle cursor);
// "grey" is the classic editor grey; "translucent" lets the ground show through.
export type TerminalThemeName = 'dark' | 'grey' | 'translucent';

const THEME_STORAGE = 'rite.terminalTheme';

const THEMES: Record<TerminalThemeName, ITheme> = {
  dark: {
    background: '#0b0d14',
    foreground: '#e7eaf2',
    cursor: '#7c9cf5',
    cursorAccent: '#0b0d14',
    selectionBackground: '#2a3450',
    selectionForeground: '#ffffff',
  },
  grey: {
    background: '#1e1e1e',
    foreground: '#d4d4d4',
    cursor: '#ffffff',
    cursorAccent: '#1e1e1e',
    selectionBackground: '#264f78',
    selectionForeground: '#ffffff',
  },
  translucent: {
    background: 'rgba(11, 13, 20, 0.62)',
    foreground: '#e7eaf2',
    cursor: '#7c9cf5',
    cursorAccent: '#0b0d14',
    selectionBackground: '#2a3450',
    selectionForeground: '#ffffff',
  },
};

export function getTerminalThemeName(): TerminalThemeName {
  const v = (typeof localStorage !== 'undefined' &&
    deviceStore.getItem(THEME_STORAGE)) as TerminalThemeName | null;
  return v && v in THEMES ? v : 'dark';
}

/** What a terminal looks like when the workspace document says nothing. */
export const DEFAULT_FONT_SIZE = 14;
export const DEFAULT_FONT_FAMILY = 'JetBrains Mono, Fira Code, monospace';

/**
 * The look the workspace document asks for (`[terminal]`, ADR 0023), as xterm options.
 * Absent fields are the shipped defaults, applied here rather than written to the file.
 */
export function terminalLook(t: TerminalSection) {
  return {
    fontSize: t.fontSize ?? DEFAULT_FONT_SIZE,
    // The chosen fonts first, the shipped ones behind: a name this machine lacks falls
    // through to a monospace face instead of the browser's proportional default.
    fontFamily: t.fontFamily ? `${t.fontFamily}, ${DEFAULT_FONT_FAMILY}` : DEFAULT_FONT_FAMILY,
    cursorStyle: t.cursorStyle ?? 'block',
    cursorBlink: t.cursorBlink ?? true,
  } as const;
}

export interface TerminalInstance {
  term: XTerm;
  fitAddon: FitAddon;
  searchAddon: SearchAddon;
  container: HTMLDivElement | null;
  isOpen: boolean; // Track if term.open() has been called
  ioDisposables: IDisposable[]; // Track I/O handlers (onData, onBinary, onResize) to prevent duplicates
  /**
   * The server session this screen talks to, once a reconnect has replaced the one the pane
   * was opened with. The pane's node keeps the first id, which keys this pool; closing the
   * pane has to end this one.
   */
  liveSessionId?: string;
}

class TerminalPool {
  private terminals = new Map<string, TerminalInstance>();
  /** Sessions whose first output was already written, so a remount does not write it again. */
  private initialized = new Set<string>();

  /**
   * Get or create a terminal instance for a session
   */
  getOrCreate(sessionId: string): TerminalInstance {
    // Return existing instance if available
    if (this.terminals.has(sessionId)) {
      return this.terminals.get(sessionId)!;
    }

    // Create new terminal instance
    const themeName = getTerminalThemeName();
    const term = new XTerm({
      ...terminalLook(useLayouts.getState().terminal),
      theme: THEMES[themeName],
      scrollback: 10000,
      allowTransparency: themeName === 'translucent',
    });

    // Add addons
    const fitAddon = new FitAddon();
    const webLinksAddon = new WebLinksAddon();
    const searchAddon = new SearchAddon();

    term.loadAddon(fitAddon);
    term.loadAddon(webLinksAddon);
    term.loadAddon(searchAddon);

    const instance: TerminalInstance = {
      term,
      fitAddon,
      searchAddon,
      container: null,
      isOpen: false,
      ioDisposables: [],
    };

    this.terminals.set(sessionId, instance);
    return instance;
  }

  /**
   * Get an existing terminal instance
   */
  get(sessionId: string): TerminalInstance | undefined {
    return this.terminals.get(sessionId);
  }

  /**
   * Remove and dispose a terminal instance
   */
  remove(sessionId: string): void {
    this.initialized.delete(sessionId);
    const instance = this.terminals.get(sessionId);
    if (instance) {
      instance.term.dispose();
      this.terminals.delete(sessionId);
    }
  }

  isInitialized(sessionId: string): boolean {
    return this.initialized.has(sessionId);
  }

  markInitialized(sessionId: string): void {
    this.initialized.add(sessionId);
  }

  /** The server session behind this pane's screen now: the first one, or its reconnect. */
  liveSession(sessionId: string): string {
    return this.terminals.get(sessionId)?.liveSessionId ?? sessionId;
  }

  /**
   * Check if a terminal exists in the pool
   */
  has(sessionId: string): boolean {
    return this.terminals.has(sessionId);
  }

  /**
   * Get all session IDs
   */
  getAllSessionIds(): string[] {
    return Array.from(this.terminals.keys());
  }

  /**
   * Switch the terminal colour theme (persisted per browser) and apply it live to
   * every open terminal. Note: turning translucency ON only affects terminals
   * created afterwards (allowTransparency is fixed at creation).
   */
  setTheme(name: TerminalThemeName): void {
    try {
      deviceStore.setItem(THEME_STORAGE, name);
    } catch {
      // ignore storage failures — the theme still applies for this session
    }
    for (const inst of this.terminals.values()) {
      inst.term.options.theme = THEMES[name];
    }
  }
}

// Global singleton instance
export const terminalPool = new TerminalPool();

/**
 * The same preference that arms the capture chord also puts the pool and the capture on the
 * page's global scope, for the desktop bench (e2e/desktop-bench). The bench drives the real
 * binary, where the glyph fault lives, and has nothing else to reach a terminal with: the
 * webview has no webdriver, and a chord pressed by hand is the thing being automated away.
 *
 * Nothing new is exposed. Anything that can run script in this page can already read the
 * terminals' DOM; the global only spares the bench from reimplementing xterm's buffer from
 * spans. Off unless the preference is set, read once at load, like the chord.
 */
if (typeof window !== 'undefined' && deviceStore.getItem(TERMINAL_DIAG_PREF) === '1') {
  (window as unknown as { __RITE_DIAG__: unknown }).__RITE_DIAG__ = {
    pool: terminalPool,
    capture: (sessionId: string): string | null => {
      const inst = terminalPool.get(sessionId);
      if (!inst?.container) return null;
      return formatTerminalDiagnostic(
        captureTerminalDiagnostic(inst.term, inst.container, getTerminalThemeName(), ''),
      );
    },
  };
}
