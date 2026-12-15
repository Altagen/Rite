/**
 * Terminal Component
 *
 * Displays an interactive terminal using xterm.js connected to an SSH session
 */

import type { SplitTarget } from '../types/pane';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { transport, Unlisten } from '../utils/transport';
import '@xterm/xterm/css/xterm.css';
import { terminalPool, getTerminalThemeName, terminalLook } from '../utils/terminalPool';
import { Backend } from '../utils/backend';
import { errorHandler, ErrorSeverity, ErrorCategory } from '../utils/errorHandler';
import { useLayouts } from '../store/layouts';
import { broadcastTargets } from '../store/broadcast';
import { attachImeGuard } from '../utils/imeGuard';
import {
  attachTerminalClipboard,
  DEFAULT_CLIPBOARD_MODE,
  pasteRunsLines,
} from '../utils/terminalClipboard';
import { attachTerminalDiagnostics, TERMINAL_DIAG_PREF } from '../utils/terminalDiagnostics';
import { deviceStore } from '../utils/deviceStore';
import { useAutoReconnect } from '../store/autoReconnect';
import { useTranslation } from '../i18n/i18n';
import { useShortcut, useBindingText } from '../shortcuts/useShortcut';
import { SnippetsModal } from './SnippetsModal';
import { PasteConfirm } from './PasteConfirm';
import { SplitMenu } from './SplitMenu';
import { SplitsModal } from './SplitsModal';

// Global cache to track if a terminal has already been initialized
// This prevents re-writing initial content on remount
const terminalInitializedCache = new Set<string>();

interface TerminalProps {
  connectionId: string;
  connectionName: string;
  onClose: () => void;
  sessionId?: string; // Optional - if provided, use existing session instead of creating new one
  isFocused?: boolean; // Optional - whether this terminal pane is focused
  onSplitHorizontal?: () => void; // Optional - callback to split this terminal horizontally
  onSplitVertical?: () => void; // Optional - callback to split this terminal vertically
  // Split and run something in the new pane — the chevron beside the split buttons.
  // Absent for a kind that cannot split, exactly like the two above.
  onSplitWith?: (direction: 'horizontal' | 'vertical', target: SplitTarget) => Promise<void>;
  // Run once, as soon as this session is streaming — see TerminalSession.initialCommand.
  initialCommand?: string;
  /** Why this pane is not what was asked for — see TerminalSession.note. */
  note?: string;
  /**
   * What this pane is, when it is not a plain terminal.
   *
   * Three slots rather than a second copy of this component: an agent pane is a
   * terminal with a different header, and the xterm lifecycle below it is where the
   * leaked resize listeners of 0.2.7 lived. Duplicating that to change a chip would
   * duplicate the class of bug with it.
   *
   * `badge` is the chip beside the name; `subtitle` the muted line after it;
   * `leadActions` the buttons that belong to this kind alone, before the shared ones.
   */
  badge?: string;
  subtitle?: string;
  leadActions?: ReactNode;
  onDetach?: () => void; // Optional - callback to detach this pane into a new tab
  /** Show this pane alone over its tab, or put the layout back — see PaneChrome. */
  onToggleZoom?: () => void;
  zoomed?: boolean;
  onDragStart?: (e: React.DragEvent) => void; // Optional - callback when pane drag starts
  onDragEnd?: () => void; // Optional - callback when pane drag ends
  onDragOver?: (e: React.DragEvent) => void; // Optional - callback when dragging over this pane
  onDrop?: (e: React.DragEvent) => void; // Optional - callback when dropping on this pane
  isDragging?: boolean; // Optional - whether a drag is in progress (to disable pointer events)
}

interface TerminalDataEvent {
  sessionId: string;
  data: string;
}

interface TerminalExitEvent {
  sessionId: string;
  exitStatus: number;
}

interface TerminalClosedEvent {
  sessionId: string;
}

interface ConnectionDeadEvent {
  sessionId: string;
  reason: string;
}

export function Terminal({
  connectionId,
  connectionName,
  onClose,
  sessionId: existingSessionId,
  isFocused,
  onSplitHorizontal,
  onSplitVertical,
  onSplitWith,
  initialCommand,
  note,
  badge,
  subtitle,
  leadActions,
  onDetach,
  onToggleZoom,
  zoomed = false,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDrop,
  isDragging,
}: TerminalProps) {
  const { t } = useTranslation();
  const terminalRef = useRef<HTMLDivElement>(null);
  const xtermRef = useRef<XTerm | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  /** Detaches the accented-input guard; replaced on every (re)attach, called on unmount. */
  const imeGuardRef = useRef<(() => void) | null>(null);
  const clipboardRef = useRef<(() => void) | null>(null);
  const diagRef = useRef<(() => void) | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const [status, setStatus] = useState<'connecting' | 'connected' | 'disconnected' | 'error'>(
    'connecting',
  );
  const [error, setError] = useState<string | null>(null);
  /** A paste waiting for its confirmation (components/PasteConfirm.tsx), or null. */
  const [pendingPaste, setPendingPaste] = useState<string | null>(null);
  const [isReconnecting, setIsReconnecting] = useState(false);
  const [showSearch, setShowSearch] = useState(false);
  // An initial command runs once per session, never again on a remount.
  const initialCommandSentRef = useRef(false);

  // The chords these buttons advertise, read from the engine that dispatches them —
  // never spelled here. A hand-written tooltip is how `Split vertical (Ctrl+Shift+V)`
  // outlived the default that moved off that chord.
  const splitHChord = useBindingText('pane.splitHorizontal');
  const splitVChord = useBindingText('pane.splitVertical');
  const searchChord = useBindingText('pane.search');
  const zoomChord = useBindingText('pane.zoom');

  // The split menu and the splits library, each open or not. Both are small enough
  // to live beside the snippets panel rather than in a store.
  const [splitMenuOpen, setSplitMenuOpen] = useState(false);
  const [noteDismissed, setNoteDismissed] = useState(false);
  const [splitsLibraryOpen, setSplitsLibraryOpen] = useState(false);

  // The live session id captured when the snippets panel is opened (null = closed).
  const [snippetSession, setSnippetSession] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState('');

  // Intelligent prompt detection state
  const promptDetectionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const promptDetectedRef = useRef<boolean>(false);

  // Store props in refs to avoid recreating terminal on prop changes
  const connectionIdRef = useRef(connectionId);
  const connectionNameRef = useRef(connectionName);
  const isLocalTerminal = connectionId === 'local';

  // Track if terminal was explicitly closed by user
  const isClosedByUserRef = useRef(false);

  // Latest reconnect handler, so the connection-dead listener (set up in an
  // effect) can trigger auto-reconnect without a use-before-define cycle.
  const reconnectRef = useRef<(auto?: boolean) => void>(() => {});

  // Update refs when props change (without triggering terminal recreation)
  useEffect(() => {
    connectionIdRef.current = connectionId;
    connectionNameRef.current = connectionName;
  }, [connectionId, connectionName]);

  // Read inside the attach's async closure, which outlives the render that started it.
  // A layout effect, so it is current before the attach's requestAnimationFrame runs.
  const isFocusedRef = useRef(isFocused);
  useLayoutEffect(() => {
    isFocusedRef.current = isFocused;
  }, [isFocused]);

  /**
   * Whether this pane may take the focus now, after an attach that awaited the backend.
   *
   * Only from nothing or from another terminal. By the time a reattach resolves the palette
   * or a dialog may have opened, and taking the focus from its input left the palette open
   * with the keys going to the shell.
   *
   * And never when the tree says another pane is the focused one. A split remounts the pane
   * that was split, whose reattach then took the keyboard back from the pane just opened:
   * the ring on one pane, the keys going to the other. `undefined` is a caller that does not
   * track focus, which keeps the old behaviour.
   */
  const mayTakeFocus = () => {
    if (isFocusedRef.current === false) return false;
    const active = document.activeElement;
    return (
      !active ||
      active === document.body ||
      active.classList.contains('xterm-helper-textarea') ||
      !!terminalRef.current?.contains(active)
    );
  };

  // Helper to focus the terminal's textarea
  const focusTerminalTextarea = () => {
    if (!terminalRef.current) return;
    const textarea = terminalRef.current.querySelector(
      '.xterm-helper-textarea',
    ) as HTMLTextAreaElement;
    if (textarea) {
      textarea.focus();
    }
  };

  // Helper to send input to backend terminal
  const sendTerminalInput = async (data: string) => {
    if (!sessionIdRef.current) {
      errorHandler.handle('Cannot send input: session ID is null', {
        severity: ErrorSeverity.ERROR,
        category: ErrorCategory.TERMINAL,
        context: { component: 'Terminal', function: 'sendTerminalInput' },
      });
      return;
    }

    try {
      const encoder = new TextEncoder();
      const bytes = Array.from(encoder.encode(data));
      // Whoever this keystroke is for: this pane alone, or every pane of a broadcasting
      // tab. The store answers with this session when the mode is off, so there is no
      // branch here and no second code path that could diverge from the normal one.
      for (const target of broadcastTargets(sessionIdRef.current)) {
        await Backend.Terminal.sendTerminalInput(target, bytes);
      }
    } catch (err) {
      errorHandler.handle('Failed to send terminal input', {
        severity: ErrorSeverity.ERROR,
        category: ErrorCategory.TERMINAL,
        originalError: err,
        context: { component: 'Terminal', sessionId: sessionIdRef.current },
      });
    }
  };

  // Tell the PTY how big the pane actually is.
  //
  // A session is created with a placeholder size (24x80) and learns the real one from
  // `onResize`. But xterm only emits that when ITS size changes, and the first `fit()`
  // runs before the handler is registered and before the session exists — so the PTY kept
  // the placeholder until someone resized the window by hand. A shell that believes it has
  // 80 columns inside a wider pane wraps a long line where the display does not, and its
  // redraw lands on the wrong row.
  const syncPtySize = async () => {
    const term = xtermRef.current;
    if (!term || !sessionIdRef.current) return;
    try {
      await Backend.Terminal.resizeTerminal(sessionIdRef.current, term.cols, term.rows);
    } catch (err) {
      errorHandler.handle('Failed to sync terminal size', {
        severity: ErrorSeverity.WARNING,
        category: ErrorCategory.TERMINAL,
        originalError: err,
        context: {
          component: 'Terminal',
          sessionId: sessionIdRef.current,
          cols: term.cols,
          rows: term.rows,
        },
      });
    }
  };

  // Helper to make terminal read-only
  const makeTerminalReadOnly = (term: XTerm) => {
    term.options.cursorBlink = false;
    term.options.disableStdin = true;
  };

  // The workspace document's look, applied to a pane already open: a font size is a new
  // cell size, so the grid is fitted again and the PTY told by `onResize`.
  const look = useLayouts((s) => s.terminal);
  useEffect(() => {
    const term = xtermRef.current;
    if (!term) return;
    const want = terminalLook(look);
    const resized =
      term.options.fontSize !== want.fontSize || term.options.fontFamily !== want.fontFamily;
    term.options.fontSize = want.fontSize;
    term.options.fontFamily = want.fontFamily;
    term.options.cursorStyle = want.cursorStyle;
    // A pane that ended stays still: its cursor blinks again on reconnect, not before.
    if (!term.options.disableStdin) term.options.cursorBlink = want.cursorBlink;
    if (resized) fitAddonRef.current?.fit();
  }, [look]);

  // Lines pasted into a program that has not asked for bracketed paste run as they land.
  // Read per paste, like the copy convention: the program can turn the mode on or off.
  const mustConfirmPaste = () =>
    useLayouts.getState().terminal.pasteConfirm !== false &&
    !!xtermRef.current &&
    !xtermRef.current.modes.bracketedPasteMode;

  // Focus the DOM when isFocused prop becomes true
  // This ensures keyboard shortcuts work when programmatically focusing a pane
  useEffect(() => {
    if (isFocused && terminalRef.current) {
      focusTerminalTextarea();
    }
  }, [isFocused, existingSessionId]);

  useEffect(() => {
    let unlistenData: Unlisten | null = null;
    let unlistenExit: Unlisten | null = null;
    let unlistenClosed: Unlisten | null = null;
    let unlistenDead: Unlisten | null = null;

    // What this mount has to give back, collected here rather than inside
    // `initializeTerminal`.
    //
    // It used to return its own cleanup, which React never saw: the value of an async
    // function is a promise, and the call below discards it. So every remount — and only
    // the active tab's panes are mounted, so every tab switch is one — added a window
    // `resize` listener, a `ResizeObserver` and two input guards, and removed none. Each
    // surviving listener runs `fit()` and pushes a size to the PTY, so one window resize
    // fired N fits and N racing `resizeTerminal` calls and the shell redrew onto rows that
    // had moved. `terminal-remount.spec.ts` counts them.
    //
    // `cancelled` is the other half: the effect can be torn down while the async body is
    // still running, and whatever it registers after that has no later chance to be
    // undone, so it is undone on the spot.
    const teardown: Array<() => void> = [];
    let cancelled = false;
    const own = (undo: () => void) => {
      if (cancelled) undo();
      else teardown.push(undo);
    };

    async function initializeTerminal() {
      if (!terminalRef.current || !existingSessionId) return;

      // Get or create terminal instance from pool
      const instance = terminalPool.getOrCreate(existingSessionId);
      const { term, fitAddon, searchAddon } = instance;

      // Only call term.open() if the terminal hasn't been opened yet
      if (!instance.isOpen) {
        term.open(terminalRef.current);
        instance.isOpen = true;
        instance.container = terminalRef.current;
      } else {
        // Terminal is already open - need to move the DOM element to this container
        // Get the xterm DOM element and move it to the new container
        const terminalElement = instance.container?.querySelector('.xterm');
        if (terminalElement && terminalRef.current) {
          terminalRef.current.appendChild(terminalElement);
        }

        // Always update the container reference
        instance.container = terminalRef.current;
      }

      fitAddon.fit();

      // NOTE: Keyboard shortcuts (pane.close, pane.split*, pane.search) are handled
      // at the TerminalManager level using capture phase to intercept before xterm
      // gets them. This is simpler and more reliable than attachCustomKeyEventHandler.

      // IMPORTANT: Focus the terminal after reattach/init to enable keyboard input
      // We use requestAnimationFrame to ensure the DOM is fully rendered
      requestAnimationFrame(() => {
        if (!mayTakeFocus()) return;
        term.focus();
        focusTerminalTextarea();
      });

      xtermRef.current = term;
      fitAddonRef.current = fitAddon;
      searchAddonRef.current = searchAddon;

      // Listen to window resize
      const handleResize = () => {
        fitAddon.fit();
      };
      window.addEventListener('resize', handleResize);
      own(() => window.removeEventListener('resize', handleResize));

      // Listen to container resize (for responsive layout)
      let resizeTimeout: ReturnType<typeof setTimeout> | null = null;
      own(() => {
        if (resizeTimeout) clearTimeout(resizeTimeout);
      });
      const resizeObserver = new ResizeObserver(() => {
        // Clear existing timeout
        if (resizeTimeout) {
          clearTimeout(resizeTimeout);
        }

        // Use a very short debounce to avoid excessive calls while still being responsive
        resizeTimeout = setTimeout(() => {
          if (fitAddonRef.current && xtermRef.current) {
            try {
              fitAddonRef.current.fit();
            } catch (e) {
              errorHandler.handle('Error fitting terminal', {
                severity: ErrorSeverity.WARNING,
                category: ErrorCategory.TERMINAL,
                originalError: e,
                context: { component: 'Terminal', function: 'resizeObserver' },
                silent: true, // Don't show to user as this can be transient
              });
            }
          }
        }, 5);
      });

      if (terminalRef.current) {
        resizeObserver.observe(terminalRef.current);
      }
      own(() => resizeObserver.disconnect());

      // Force initial fit after a short delay
      const initialFit = setTimeout(() => {
        if (fitAddonRef.current) {
          fitAddonRef.current.fit();
        }
      }, 100);
      own(() => clearTimeout(initialFit));

      // IMPORTANT: Always register input/output handlers on every mount
      // These handlers are needed for terminal interaction and must be re-registered
      // when the component remounts (e.g., after tab switch)

      // First, dispose any existing I/O handlers to prevent duplicates
      if (instance.ioDisposables.length > 0) {
        instance.ioDisposables.forEach((d) => d.dispose());
        instance.ioDisposables = [];
      }

      // Accented input in the desktop webview (utils/imeGuard.ts). Attached to the
      // CONTAINER, not the textarea: xterm registers its own `input` listener with
      // capture on the textarea, and capture runs an ancestor before the target — a
      // listener added later on the same element would run second, after the damage.
      imeGuardRef.current?.();
      imeGuardRef.current = terminalRef.current
        ? attachImeGuard(terminalRef.current, { send: (data) => sendTerminalInput(data) })
        : null;

      // Copying out, and not pasting nothing in (utils/terminalClipboard.ts). On the
      // container for the same reason, and the selection is read from xterm rather than
      // from the DOM: a terminal's selection is its own.
      clipboardRef.current?.();
      clipboardRef.current = terminalRef.current
        ? attachTerminalClipboard(terminalRef.current, {
            selection: () => xtermRef.current?.getSelection() ?? '',
            // Read per event rather than captured, so editing the document takes effect
            // on the next gesture instead of on the next pane. `null` means the document
            // said nothing, and the default is the terminal's to apply — not the file's
            // to repeat (ADR 0023, addendum).
            mode: () => useLayouts.getState().copyMode ?? DEFAULT_CLIPBOARD_MODE,
            // xterm's own paste, so the bracketing and the `bracketedPasteMode` it
            // depends on stay the library's business — through the confirmation first
            // when the lines would run one by one.
            paste: (text) => {
              if (mustConfirmPaste() && pasteRunsLines(text)) setPendingPaste(text);
              else xtermRef.current?.paste(text);
            },
            confirmLines: () => mustConfirmPaste(),
            // And xterm's own clearSelection, for the same reason: the highlight is
            // drawn from its selection service, not from a DOM selection.
            release: () => xtermRef.current?.clearSelection(),
          })
        : null;

      // And the capture chord, which registers nothing unless the preference is set
      // (utils/terminalDiagnostics.ts). Same container and same capture phase as the two
      // above, so the chord is taken before xterm can send it to the shell.
      diagRef.current?.();
      diagRef.current = terminalRef.current
        ? attachTerminalDiagnostics(terminalRef.current, {
            enabled: () => deviceStore.getItem(TERMINAL_DIAG_PREF) === '1',
            term: () => xtermRef.current,
            themeName: () => getTerminalThemeName(),
            deliver: async (text) => {
              try {
                await navigator.clipboard.writeText(text);
                return true;
              } catch {
                // A clipboard the engine refuses is not a failed capture: the console
                // already has it, which is the copy that matters.
                return false;
              }
            },
          })
        : null;

      // Handle terminal input (both text and binary data)
      const onDataDisposable = term.onData((data) => sendTerminalInput(data));
      const onBinaryDisposable = term.onBinary((data) => sendTerminalInput(data));

      // Handle terminal resize
      const onResizeDisposable = term.onResize(async ({ cols, rows }) => {
        if (sessionIdRef.current) {
          try {
            await Backend.Terminal.resizeTerminal(sessionIdRef.current, cols, rows);
          } catch (err) {
            errorHandler.handle('Failed to resize terminal', {
              severity: ErrorSeverity.WARNING,
              category: ErrorCategory.TERMINAL,
              originalError: err,
              context: { component: 'Terminal', sessionId: sessionIdRef.current, cols, rows },
              silent: true, // Don't show to user, just log
            });
          }
        }
      });

      // Store disposables in the pool to track them across remounts
      instance.ioDisposables.push(onDataDisposable, onBinaryDisposable, onResizeDisposable);

      // IMPORTANT: Always register backend event listeners on every mount
      // These listeners must be re-registered when the component remounts (e.g., after tab switch)

      // Set sessionIdRef BEFORE registering listeners to avoid a race condition:
      // if the backend emits terminal-data between listen() and the later assignment,
      // the null-check would silently drop the event (including the initial SSH prompt).
      sessionIdRef.current = existingSessionId;
      await syncPtySize();

      // Set up event listeners for terminal data
      // This must be done on EVERY mount to receive backend output
      unlistenData = await transport().listen<TerminalDataEvent>('terminal-data', (payload) => {
        if (payload.sessionId === sessionIdRef.current && xtermRef.current) {
          // The bytes go to xterm as they are: a chunk ends wherever the read ended, often
          // inside a multi-byte character, and xterm's decoder keeps that half for the
          // next chunk. Decoding each chunk alone turned a split `─` into `��`, two cells
          // where the program counted one, and everything it drew after was off by one.
          const dataBytes = Uint8Array.from(atob(payload.data), (c) => c.charCodeAt(0));
          xtermRef.current.write(dataBytes);

          // Intelligent prompt detection: check if we have printable characters
          // Applies to all terminals (local and SSH) to cancel the fallback timer.
          if (!promptDetectedRef.current) {
            // Printable ASCII, or any byte of a multi-byte character.
            const hasPrintable = dataBytes.some((b) => (b >= 32 && b <= 126) || b > 127);

            if (hasPrintable) {
              promptDetectedRef.current = true;
              if (promptDetectionTimerRef.current) {
                clearTimeout(promptDetectionTimerRef.current);
                promptDetectionTimerRef.current = null;
              }
            }
          }
        }
      });

      unlistenExit = await transport().listen<TerminalExitEvent>('terminal-exit', (payload) => {
        if (payload.sessionId === sessionIdRef.current && xtermRef.current) {
          xtermRef.current.write(`\r\n\nSession ended with exit status ${payload.exitStatus}\r\n`);
          setStatus('disconnected');
          makeTerminalReadOnly(xtermRef.current);
        }
      });

      unlistenClosed = await transport().listen<TerminalClosedEvent>(
        'terminal-closed',
        (payload) => {
          if (payload.sessionId === sessionIdRef.current && xtermRef.current) {
            xtermRef.current.write('\r\n\nConnection closed\r\n');
            setStatus('disconnected');
            makeTerminalReadOnly(xtermRef.current);
          }
        },
      );

      unlistenDead = await transport().listen<ConnectionDeadEvent>('connection-dead', (payload) => {
        if (payload.sessionId === sessionIdRef.current && xtermRef.current) {
          // Auto-reconnect is opt-in (off by default): reconnecting opens a NEW
          // shell, losing history and on-screen output — so we never force it.
          if (!isLocalTerminal && useAutoReconnect.getState().enabled) {
            xtermRef.current.write(
              '\r\n\n\x1b[33mConnection lost — reconnecting automatically…\x1b[0m\r\n',
            );
            reconnectRef.current(true);
          } else {
            xtermRef.current.write(`\r\n\n\x1b[31mConnection lost: ${payload.reason}\x1b[0m\r\n`);
            xtermRef.current.write(
              "\x1b[33mReconnecting opens a new shell (history and on-screen output are lost). Use Reconnect when you're ready.\x1b[0m\r\n",
            );
            setError(`Connection lost: ${payload.reason}`);
            setStatus('error');
            makeTerminalReadOnly(xtermRef.current);
          }
        }
      });

      // Only initialize session if this is a new terminal (not reattached)
      const isNewTerminal = !terminalInitializedCache.has(existingSessionId);

      if (isNewTerminal) {
        setStatus('connected');
        terminalInitializedCache.add(existingSessionId);

        // Write connection banner for SSH terminals before claiming buffered output,
        // so the display order is: t('term.connected') → MOTD → shell prompt.
        if (!isLocalTerminal) {
          term.write(`Connected to ${connectionNameRef.current}\r\n\n`);
        }

        // Claim the initial output buffer: SSH data that arrived before the
        // frontend's listeners were registered is held in the Rust buffer.
        // Claiming it atomically drains the buffer and switches to streaming mode,
        // so future data is emitted as terminal-data events (caught by the
        // listeners registered above). This eliminates the race condition —
        // no timing hacks needed.
        promptDetectedRef.current = false;
        try {
          const bufferedBase64 = await Backend.Terminal.claimSessionOutput(existingSessionId);
          if (bufferedBase64 && bufferedBase64.length > 0 && xtermRef.current) {
            xtermRef.current.write(Uint8Array.from(atob(bufferedBase64), (c) => c.charCodeAt(0)));
            promptDetectedRef.current = true;
          }
        } catch {
          // claim is best-effort; streaming mode still activates on claim error
        }

        // A pane opened with something to run (a split preset, a dashboard action)
        // runs it here and nowhere else, because here is the first place the session
        // is known to be readable: the claim above is what switched it out of the
        // backend's buffer, and a shell discards whatever is queued while it sets the
        // tty up — so sending early is not early, it is gone, leaving a clean prompt
        // that looks like the pane was asked for nothing.
        const runInitialCommand = () => {
          if (!initialCommand || initialCommandSentRef.current) return;
          if (!sessionIdRef.current) return;
          initialCommandSentRef.current = true;
          sendTerminalInput(`${initialCommand}\n`);
        };

        if (promptDetectedRef.current) {
          // The claimed buffer already held a prompt: the shell is reading.
          runInitialCommand();
        } else {
          // Fallback: the buffer was empty (local terminal, or SSH connected so fast
          // that no data arrived yet), so a newline makes the shell re-display its
          // prompt. The initial command rides the same timer rather than starting a
          // second one — one readiness heuristic in this file, not two.
          promptDetectionTimerRef.current = setTimeout(
            () => {
              if (!promptDetectedRef.current && sessionIdRef.current && xtermRef.current) {
                sendTerminalInput('\n');
              }
              runInitialCommand();
            },
            isLocalTerminal ? 150 : 400,
          );
        }
      } else {
        // Terminal already exists - reattaching to existing instance
        sessionIdRef.current = existingSessionId;
        await syncPtySize();
        setStatus('connected');

        // Focus the terminal when reattaching
        if (xtermRef.current) {
          requestAnimationFrame(() => {
            if (!mayTakeFocus()) return;
            xtermRef.current?.focus();
            focusTerminalTextarea();
          });
        }
      }

      // The guards are bound to this container, which goes away with the mount. They
      // already release the previous one above, so they never accumulated — this is so the
      // release happens at unmount rather than waiting for a mount that may not come.
      own(() => {
        imeGuardRef.current?.();
        imeGuardRef.current = null;
        clipboardRef.current?.();
        clipboardRef.current = null;
        diagRef.current?.();
        diagRef.current = null;
      });
      // I/O disposables stay with the terminal pool, disposed when the next mount
      // re-registers them.
    }

    initializeTerminal();

    return () => {
      // Cleanup
      cancelled = true;
      teardown.forEach((undo) => undo());
      teardown.length = 0;
      if (promptDetectionTimerRef.current) {
        clearTimeout(promptDetectionTimerRef.current);
        promptDetectionTimerRef.current = null;
      }
      if (unlistenData) unlistenData();
      if (unlistenExit) unlistenExit();
      if (unlistenClosed) unlistenClosed();
      if (unlistenDead) unlistenDead();

      if (sessionIdRef.current) {
        if (isClosedByUserRef.current) {
          // User explicitly closed - remove from pool
          // Note: disconnect_terminal is already called in handleClose()
          terminalInitializedCache.delete(sessionIdRef.current);
          terminalPool.remove(sessionIdRef.current);
        } else {
          // React remount - keep terminal in pool
          // Don't clear instance.container - the DOM element is still alive
        }
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentionally only recreates on session ID change
  }, [existingSessionId]);

  const handleClose = async () => {
    // Mark that user explicitly closed this terminal
    isClosedByUserRef.current = true;

    if (sessionIdRef.current) {
      try {
        await Backend.Terminal.disconnectTerminal(sessionIdRef.current);
      } catch (err) {
        errorHandler.handle('Failed to disconnect terminal', {
          severity: ErrorSeverity.WARNING,
          category: ErrorCategory.TERMINAL,
          originalError: err,
          context: { component: 'Terminal', sessionId: sessionIdRef.current },
          silent: true, // Don't show to user on close
        });
      }
    }
    onClose();
  };

  const handleReconnect = async (auto = false) => {
    if (!xtermRef.current) return;

    setIsReconnecting(true);
    setError(null);
    setStatus('connecting');

    const term = xtermRef.current;

    // Re-enable terminal input
    term.options.cursorBlink = terminalLook(useLayouts.getState().terminal).cursorBlink;
    term.options.disableStdin = false;

    if (!auto) {
      // Manual reconnect: clear the (frozen) old output and show progress.
      term.clear();
      term.write(`Reconnecting to ${connectionName}...\r\n`);
    }

    try {
      const sessionId = await Backend.Terminal.connectTerminal(connectionId);

      sessionIdRef.current = sessionId;
      await syncPtySize();
      setStatus('connected');

      // Claim the fresh session's buffered output so the new shell shows up
      // (the listeners above already match on the new sessionId).
      try {
        const bufferedBase64 = await Backend.Terminal.claimSessionOutput(sessionId);
        if (bufferedBase64 && bufferedBase64.length > 0 && xtermRef.current) {
          const bytes = Uint8Array.from(atob(bufferedBase64), (c) => c.charCodeAt(0));
          xtermRef.current.write(bytes);
        }
      } catch {
        // best-effort; streaming mode still activates on claim error
      }

      if (auto) {
        term.write(
          '\r\n\x1b[33m⚠ Connection lost — automatically reconnected. This is a new shell: your previous history, on-screen output and any running job were lost.\x1b[0m\r\n\n',
        );
      } else {
        term.write('Connected!\r\n\n');
      }
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      errorHandler.handle('Terminal reconnection failed', {
        severity: ErrorSeverity.ERROR,
        category: ErrorCategory.TERMINAL,
        originalError: err,
        context: {
          component: 'Terminal',
          connectionId,
          connectionName,
        },
      });
      setError(errorMessage);
      setStatus('error');
      term.write(`\x1b[31mReconnection failed: ${errorMessage}\x1b[0m\r\n`);
    } finally {
      setIsReconnecting(false);
    }
  };
  // Keep the ref pointing at the latest reconnect handler so the connection-dead
  // listener can call it (updated after render, not during).
  useEffect(() => {
    reconnectRef.current = handleReconnect;
  });

  // Search is the focused pane's command, so only the focused pane answers it —
  // before, every mounted terminal opened its own find bar on one keypress.
  useShortcut('pane.search', () => setShowSearch(true), isFocused);

  // Escape closes the find bar. Not a bound command: it is the dismissal every
  // dialog in the app already uses, and making it remappable would let someone
  // remove the only way out of a bar that covers the terminal.
  useEffect(() => {
    if (!showSearch) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setShowSearch(false);
      setSearchTerm('');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showSearch]);

  const handleSearch = (direction: 'next' | 'previous') => {
    if (!searchAddonRef.current || !searchTerm) return;

    if (direction === 'next') {
      searchAddonRef.current.findNext(searchTerm, { caseSensitive: false });
    } else {
      searchAddonRef.current.findPrevious(searchTerm, { caseSensitive: false });
    }
  };

  // Handle click to focus terminal
  const handleTerminalClick = () => {
    focusTerminalTextarea();
  };

  return (
    <div
      className="flex flex-1 flex-col bg-background overflow-hidden w-full rounded-xl border border-border"
      onClick={handleTerminalClick}
      onDragOver={onDragOver}
      onDrop={onDrop}
    >
      {/* Terminal Header - keep pointer events enabled for grip dots */}
      <div className="pointer-events-auto flex w-full items-center justify-between border-b border-border bg-card px-4 py-2 flex-shrink-0">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            {/* Only show connection status for remote terminals */}
            {!isLocalTerminal && (
              <>
                {status === 'connecting' && (
                  <div className="h-2 w-2 animate-pulse rounded-full bg-yellow-500" />
                )}
                {status === 'connected' && <div className="h-2 w-2 rounded-full bg-green-500" />}
                {status === 'disconnected' && <div className="h-2 w-2 rounded-full bg-gray-500" />}
                {status === 'error' && <div className="h-2 w-2 rounded-full bg-red-500" />}
              </>
            )}
            <span className="text-sm font-medium">{connectionName}</span>
            {badge && (
              <span className="rounded bg-primary/10 px-1.5 py-0.5 text-xs font-medium text-primary">
                {badge}
              </span>
            )}
          </div>
          {subtitle && (
            <span className="truncate text-xs text-muted-foreground" title={subtitle}>
              {subtitle}
            </span>
          )}
          {!isLocalTerminal && (
            <>
              {status === 'connecting' && (
                <span className="text-xs text-muted-foreground">
                  {isReconnecting ? t('term.reconnecting') : t('term.connecting')}
                </span>
              )}
              {status === 'error' && error && <span className="text-xs text-red-500">{error}</span>}
              {status === 'disconnected' && (
                <span className="text-xs text-muted-foreground">{t('term.disconnected')}</span>
              )}
            </>
          )}
        </div>

        <div className="flex items-center gap-2">
          {leadActions}
          {/* Drag handle - 6 grip dots */}
          {onDragStart && onDragEnd && (
            <div
              draggable
              onDragStart={(e) => {
                e.stopPropagation();
                if (onDragStart) onDragStart(e);
              }}
              onDragEnd={(e) => {
                e.stopPropagation();
                if (onDragEnd) onDragEnd();
              }}
              className="flex flex-col gap-0.5 p-1 cursor-move rounded hover:bg-muted transition-colors"
              title={t('term.dragPane')}
            >
              <div className="flex gap-0.5">
                <div className="h-1 w-1 rounded-full bg-muted-foreground/50" />
                <div className="h-1 w-1 rounded-full bg-muted-foreground/50" />
              </div>
              <div className="flex gap-0.5">
                <div className="h-1 w-1 rounded-full bg-muted-foreground/50" />
                <div className="h-1 w-1 rounded-full bg-muted-foreground/50" />
              </div>
              <div className="flex gap-0.5">
                <div className="h-1 w-1 rounded-full bg-muted-foreground/50" />
                <div className="h-1 w-1 rounded-full bg-muted-foreground/50" />
              </div>
            </div>
          )}

          {/* Reconnect button - shown when disconnected or error (not for local terminals) */}
          {!isLocalTerminal && (status === 'disconnected' || status === 'error') && (
            <button
              onClick={() => handleReconnect()}
              disabled={isReconnecting}
              className="rounded bg-primary px-3 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 transition-colors"
              title={t('term.reconnect')}
            >
              <div className="flex items-center gap-1">
                <svg className="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"
                  />
                </svg>
                <span>{t('term.reconnect')}</span>
              </div>
            </button>
          )}

          {/* Split buttons */}
          {onSplitHorizontal && (
            <button
              onClick={onSplitHorizontal}
              className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
              title={t('term.splitH', { chord: splitHChord })}
            >
              <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M9 4H5a2 2 0 00-2 2v12a2 2 0 002 2h4m10-2V6a2 2 0 00-2-2h-4"
                />
              </svg>
            </button>
          )}
          {onSplitVertical && (
            <button
              onClick={onSplitVertical}
              className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
              title={t('term.splitV', { chord: splitVChord })}
            >
              <svg
                className="h-4 w-4 [transform:rotate(90deg)]"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M9 4H5a2 2 0 00-2 2v12a2 2 0 002 2h4m10-2V6a2 2 0 00-2-2h-4"
                />
              </svg>
            </button>
          )}

          {/* Split with… — everything the plain buttons above deliberately do not do.
              Narrow on purpose: most people never open it, and it must not read as a
              third split action. */}
          {onSplitWith && (
            <div className="relative">
              <button
                onClick={() => setSplitMenuOpen((v) => !v)}
                className="rounded px-0.5 py-1 text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
                title={t('split.more')}
                aria-haspopup="menu"
                aria-expanded={splitMenuOpen}
                data-testid="split-more"
              >
                <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M6 9l6 6 6-6"
                  />
                </svg>
              </button>
              {splitMenuOpen && (
                <SplitMenu
                  direction="horizontal"
                  onSplitWith={onSplitWith}
                  onConfigure={() => setSplitsLibraryOpen(true)}
                  onClose={() => setSplitMenuOpen(false)}
                />
              )}
            </div>
          )}

          {/* Zoom: this pane alone over the tab, or the layout back. Lit while zoomed,
              which is the pane's half of the indicator; the tab carries the other. */}
          {onToggleZoom && (
            <button
              onClick={onToggleZoom}
              className={`rounded p-1 transition-colors ${
                zoomed
                  ? 'bg-primary/20 text-primary hover:bg-primary/30'
                  : 'text-muted-foreground hover:bg-muted hover:text-foreground'
              }`}
              title={
                zoomed
                  ? t('term.unzoom', { chord: zoomChord })
                  : t('term.zoom', { chord: zoomChord })
              }
              aria-pressed={zoomed}
              data-testid="pane-zoom"
            >
              <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d={
                    zoomed
                      ? 'M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5'
                      : 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5'
                  }
                />
              </svg>
            </button>
          )}

          {/* Detach button - move pane to new tab */}
          {onDetach && (
            <button
              onClick={onDetach}
              className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
              title={t('term.detach')}
            >
              <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"
                />
              </svg>
            </button>
          )}

          {/* Snippets button — run a saved command on this pane (or broadcast) */}
          <button
            onClick={() => setSnippetSession(sessionIdRef.current || existingSessionId || null)}
            className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
            title={t('what.tip', { name: t('term.snippets'), what: t('what.snippets') })}
            data-testid="pane-snippets"
          >
            <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M8 9l-3 3 3 3M16 9l3 3-3 3M13 6l-2 12"
              />
            </svg>
          </button>

          {/* Search button */}
          <button
            onClick={() => setShowSearch(!showSearch)}
            className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
            title={t('term.searchIn', { chord: searchChord })}
          >
            <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
              />
            </svg>
          </button>

          <button
            onClick={handleClose}
            className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
            title={t('term.closeTerminal')}
          >
            <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M6 18L18 6M6 6l12 12"
              />
            </svg>
          </button>
        </div>
      </div>

      {/* Why this pane is not what was asked for. A layout named a machine this
          computer could not open, so the pane is a plain shell instead — and nothing
          else on screen would say so. Dismissible, because once read it is noise. */}
      {note && !noteDismissed && (
        <div
          className="flex w-full items-start gap-2 border-b border-amber-500/40 bg-amber-500/10 px-4 py-2 text-xs leading-relaxed flex-shrink-0"
          data-testid="pane-note"
        >
          <span aria-hidden>⚠</span>
          <span className="min-w-0 flex-1">{note}</span>
          <button
            onClick={() => setNoteDismissed(true)}
            className="flex-none rounded px-1 text-muted-foreground hover:text-foreground"
            aria-label={t('term.dismiss')}
            title={t('term.dismiss')}
          >
            ✕
          </button>
        </div>
      )}

      {/* Search Bar */}
      {showSearch && (
        <div className="flex w-full items-center gap-2 border-b border-border bg-card px-4 py-2 flex-shrink-0">
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleSearch(e.shiftKey ? 'previous' : 'next');
              }
            }}
            placeholder={t('term.searchPlaceholder')}
            className="flex-1 rounded border border-border bg-input px-3 py-1 text-sm text-foreground focus:border-primary focus:outline-none"
            autoFocus
          />
          <button
            onClick={() => handleSearch('previous')}
            disabled={!searchTerm}
            className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
            title={t('term.prev')}
          >
            <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M5 15l7-7 7 7"
              />
            </svg>
          </button>
          <button
            onClick={() => handleSearch('next')}
            disabled={!searchTerm}
            className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
            title={t('term.next')}
          >
            <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M19 9l-7 7-7-7"
              />
            </svg>
          </button>
          <button
            onClick={() => {
              setShowSearch(false);
              setSearchTerm('');
            }}
            className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
            title={t('term.closeSearch')}
          >
            <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M6 18L18 6M6 6l12 12"
              />
            </svg>
          </button>
        </div>
      )}

      {/* Terminal Container */}
      <div
        ref={terminalRef}
        className="flex-1 p-2 overflow-hidden min-h-0"
        style={{
          pointerEvents: isDragging ? 'none' : 'auto',
        }}
      />

      {splitsLibraryOpen && <SplitsModal onClose={() => setSplitsLibraryOpen(false)} />}

      {pendingPaste !== null && (
        <PasteConfirm
          text={pendingPaste}
          onPaste={() => {
            xtermRef.current?.paste(pendingPaste);
            setPendingPaste(null);
            focusTerminalTextarea();
          }}
          onCancel={() => {
            setPendingPaste(null);
            focusTerminalTextarea();
          }}
        />
      )}

      {snippetSession && (
        <SnippetsModal
          sessionId={snippetSession}
          paneLabel={connectionName}
          onClose={() => setSnippetSession(null)}
        />
      )}
    </div>
  );
}
