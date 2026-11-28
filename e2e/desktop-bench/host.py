#!/usr/bin/env python3
"""
The glyph probe: the real Rite binary on THIS desktop, driven end to end, looking for
characters that outlive the line they were on.

    python3 -I e2e/desktop-bench/host.py [scenario ...]      # default: all
    python3 -I e2e/desktop-bench/host.py --list

WHY ON THE HOST AND NOT IN THE BENCH CONTAINER. The fault is visual and only reported in
the desktop client: bytes leave clean, the screen shows two lines merged. If the remnant
lives in the paint, it depends on what paints — the GPU, the compositor, the session
type. The container's Xvfb is software X11; this desktop is KWin on Wayland. Both are
worth running, and only this one is where the fault was seen.

It touches nothing of the running instance. The binary gets its own data and config
directories (a fresh vault, the diagnostic preference set), its own app-id so it is a
separate GTK application, and a copy of the frontend with the bench agent injected —
the shipped bundle never carries it. All of it lives under one temporary directory.

THREE LAYERS, THREE CHANNELS, at every checkpoint:

  1. BUFFER   xterm's own buffer, read through the pool the diagnostic preference puts
              on the page (utils/terminalPool.ts).
  2. DOM      the row elements the DOM renderer produced. A row that disagrees with the
              buffer is a layer-2 remnant. utils/terminalDiagnostics.ts does the reading.
  3. PIXELS   two screenshots of the terminal: as it is, then after the terminal is hidden
              and shown, which makes WebKit repaint every pixel of it from the DOM. If
              buffer and DOM did not change between the two and the pixels did, the first
              screenshot was stale: a layer-3 remnant. No screenshot is judged by eye.

TWO WAYS IN. `term.input(data, true)` is xterm's own entry for typed data: it reaches
`onData` and the PTY as a keypress does, but skips the hidden textarea and the IME guard.
REAL keys take that path too: xdotool on the container's X server, and on this desktop a
uinput virtual keyboard (fr azerty), which types into whatever window is active — so no
burst starts until a lone Shift has been seen by the probe terminal's own textarea, and
no Return is pressed in Claude's box until the buffer proves the box holds exactly what
was meant (empty, or the prompt).

SCENARIOS, each at four window sizes (RITE_PROBE_SIZES narrows them):
  selftest      plants a remnant in each layer; the run means nothing if one goes unseen
  bash, fish    typing, erasing, long lines, scrolling, rewriting in place, clear
  keys-*        the same shells with real keys, dead-key accents included
  glyphs        tui-glyphs.py: the shapes of a Claude answer, replayed
  claude-*      Claude's input box through term.input; never submitted
  ckeys-*       Claude's input box with real keys: newlines in an empty box, accents
  paste         the real paste chord into a shell and into Claude's box (the user's
                clipboard text is put back afterwards)
  answer-*      by name only: two minimal REAL prompts, on the user's account

WINDOW CONTROL is KWin's own scripting over DBus: resize, maximise, fullscreen, activate.
Screenshots are spectacle's background mode on the active window, without decorations,
each proved by a random-colour stamp the page paints first. probe-x11.sh runs the same
probe on the bench container's Xvfb.
"""
import json, os, queue, re, shutil, signal, subprocess, sys, tempfile, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
BENCH = os.path.join(REPO, "e2e", "desktop-bench")
PORT = 9931  # the agent's constant (agent.js)
APP_ID = "io.github.altagen.rite.probe"
OUT = os.environ.get("RITE_PROBE_OUT") or os.path.join(BENCH, "out", "probe")

# KDE: the desktop the fault was reported on — KWin moves the window, spectacle shoots it,
# and keystrokes go in through xterm (no real keys: they would land in whatever window the
# user is in). X11: a throwaway Xvfb, as in the bench container — xdotool moves it, `import`
# shoots it, and keys are REAL, through GTK's input method and WebKit's textarea.
BACKEND = os.environ.get("RITE_PROBE_BACKEND") or (
    "kde" if os.environ.get("WAYLAND_DISPLAY") and shutil.which("qdbus6") else "x11")

# ── the broker (same protocol as bench.py: the agent long-polls one expression) ───
_cmds: "queue.Queue[dict]" = queue.Queue()
_results: "dict[str, dict]" = {}
_hello = threading.Event()


class Broker(BaseHTTPRequestHandler):
    def _send(self, code, body=b""):
        self.send_response(code)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if body:
            self.wfile.write(body)

    def do_GET(self):
        if self.path == "/cmd":
            try:
                cmd = _cmds.get(timeout=0.4)
            except queue.Empty:
                cmd = {}
            return self._send(200, json.dumps(cmd).encode())
        self._send(404)

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(n).decode("utf-8", "replace")
        if self.path == "/res":
            msg = json.loads(body)
            _results[msg["id"]] = msg
        elif self.path == "/hello":
            _hello.set()
        self._send(204)

    def log_message(self, *a):
        pass

    def handle_one_request(self):
        try:
            super().handle_one_request()
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True


_seq = 0


def js(expr, timeout=15):
    """Evaluate one expression in the page; a promise is awaited."""
    global _seq
    _seq += 1
    ident = f"h{_seq}"
    _cmds.put({"id": ident, "js": expr})
    deadline = time.time() + timeout
    while time.time() < deadline:
        if ident in _results:
            msg = _results.pop(ident)
            if not msg["ok"]:
                raise RuntimeError(f"page error: {msg['value']}")
            return msg["value"]
        time.sleep(0.02)
    raise TimeoutError(f"no answer for {expr[:80]}")


# ── KWin: the window, by its app-id ──────────────────────────────────────────────
def kwin(body):
    """Run a KWin script against the probe's window, bound as `w`. Returns nothing: KWin
    scripts answer into the journal, and nothing here needs an answer — the page reports
    its own size.

    The window is found by PID and by nothing else. On Wayland a GTK window announces the
    program name, not RITE_APP_ID: this window and the user's own Rite both say `rite`, and
    matching on that resized the wrong one."""
    src = (
        "(function(){ var w = null; var ws = workspace.windowList();"
        f" for (var i = 0; i < ws.length; i++) {{ if (ws[i].pid === {APP.pid} && ws[i].normalWindow) {{ w = ws[i]; }} }}"
        " if (!w) return; " + body + " })();"
    )
    fd, path = tempfile.mkstemp(suffix=".js", dir=WORK)
    with os.fdopen(fd, "w") as f:
        f.write(src)
    name = f"riteprobe{time.time_ns()}"
    sid = subprocess.run(
        ["qdbus6", "org.kde.KWin", "/Scripting", "org.kde.kwin.Scripting.loadScript", path, name],
        capture_output=True, text=True,
    ).stdout.strip()
    if sid.lstrip("-").isdigit() and int(sid) >= 0:
        subprocess.run(["qdbus6", "org.kde.KWin", f"/Scripting/Script{sid}", "org.kde.kwin.Script.run"],
                       capture_output=True)
        time.sleep(0.15)
        subprocess.run(["qdbus6", "org.kde.KWin", "/Scripting", "org.kde.kwin.Scripting.unloadScript", name],
                       capture_output=True)
    os.unlink(path)


def xdo(*args):
    return subprocess.run(["xdotool", *args], capture_output=True, text=True).stdout.strip()


_WID = None


def x11_window():
    """The probe's window on the Xvfb display: the visible one owned by the binary's PID."""
    global _WID
    if _WID:
        return _WID
    for _ in range(60):
        for wid in xdo("search", "--onlyvisible", "--pid", str(APP.pid)).split():
            m = re.search(r"Geometry: (\d+)x(\d+)", xdo("getwindowgeometry", wid))
            if m and int(m.group(1)) > 200:
                _WID = wid
                return wid
        time.sleep(0.5)
    raise RuntimeError("no Rite window on the X display")


def activate():
    if BACKEND == "x11":
        # No window manager on Xvfb to grant activation; input focus is all a key needs.
        wid = x11_window()
        xdo("windowraise", wid)
        xdo("windowfocus", "--sync", wid)
        time.sleep(0.2)
        return
    kwin("workspace.activeWindow = w;")
    time.sleep(0.3)


def set_window(mode, w=None, h=None):
    """normal WxH, maximised, or fullscreen — and wait for xterm to refit."""
    if BACKEND == "x11":
        wid = x11_window()
        if mode in ("fullscreen", "max"):
            # No window manager to maximise or fullscreen: the whole screen is the nearest.
            sw, sh = XVFB_SIZE
            xdo("windowmove", wid, "0", "0")
            xdo("windowsize", wid, str(sw), str(sh if mode == "fullscreen" else sh - 40))
        else:
            xdo("windowmove", wid, "40", "40")
            xdo("windowsize", wid, str(w), str(h))
        time.sleep(1.6)
        return
    if mode == "fullscreen":
        kwin("w.setMaximize(false,false); w.fullScreen = true; workspace.activeWindow = w;")
    elif mode == "max":
        kwin("w.fullScreen = false; w.setMaximize(true,true); workspace.activeWindow = w;")
    else:
        kwin(
            "w.fullScreen = false; w.setMaximize(false,false);"
            f" w.frameGeometry = {{x: 60, y: 60, width: {w}, height: {h}}};"
            " workspace.activeWindow = w;"
        )
    time.sleep(1.6)


# ── the terminal, through the pool ───────────────────────────────────────────────
ACTIVE = "window.__RITE_DIAG__.pool"


def term_expr():
    """The terminal the current scenario opened (open_terminal pins it); failing that, the
    one whose container is visible and largest. Pinned, because every checkpoint hands
    the focus back to this terminal, and a guess that picked another pane once sent real
    keys meant for Claude's box to a shell."""
    return (
        "(() => { const p = window.__RITE_DIAG__.pool; const pin = window.__probeSid;"
        " if (pin) { const i = p.get(pin); if (i && i.container && i.container.isConnected) return { id: pin, i }; }"
        " let best = null, area = -1;"
        " for (const id of p.getAllSessionIds()) { const i = p.get(id);"
        "   if (!i || !i.container || !i.container.isConnected) continue;"
        "   const r = i.container.getBoundingClientRect(); const a = r.width * r.height;"
        "   if (a > area) { area = a; best = { id, i }; } }"
        " return best; })()"
    )


def send(data, per_char=0.0):
    """Typed data into the active terminal. `per_char` > 0 sends one character at a time,
    the way a person types — a TUI redraws on every key, and that redraw is the suspect."""
    if per_char <= 0:
        js(f"(() => {{ const b = {term_expr()}; b.i.term.input({json.dumps(data)}, true); return 1; }})()")
        return
    for ch in data:
        js(f"(() => {{ const b = {term_expr()}; b.i.term.input({json.dumps(ch)}, true); return 1; }})()")
        time.sleep(per_char)


def keys(*items, delay=0.05):
    """REAL keystrokes: each item is literal text for `xdotool type`, or
    `<keysym>` for one key — `<dead_circumflex>`, `<shift+Return>`, `<BackSpace>`.
    They travel the path a person's do: X, GTK's input method, WebKit, the hidden textarea,
    the IME guard, xterm."""
    if BACKEND != "x11":
        return ukeys(*items, delay=delay)
    activate()
    for it in items:
        if it.startswith("<") and it.endswith(">"):
            xdo("key", "--delay", str(int(delay * 1000)), it[1:-1])
        else:
            xdo("type", "--delay", str(int(delay * 1000)), it)
        time.sleep(delay)
    time.sleep(0.3)


# ── real keys on the desktop: a uinput keyboard ──────────────────────────────────
# KDE gives no way to type into one window only; a virtual keyboard types into whatever
# window is active. So no burst starts until a lone Shift press has been SEEN by the probe's
# page (a keydown counter it keeps): a Shift landing anywhere else types nothing. The codes
# are positions, read through the session's layout — fr azerty here (RITE_PROBE_LAYOUT).
import fcntl, struct

EV_SYN, EV_KEY = 0, 1
_K = {"esc": 1, "1": 2, "2": 3, "3": 4, "4": 5, "5": 6, "6": 7, "7": 8, "8": 9, "9": 10, "0": 11,
      "minus": 12, "equal": 13, "bs": 14, "tab": 15, "lbrace": 26, "rbrace": 27, "enter": 28,
      "ctrl": 29, "semicolon": 39, "apostrophe": 40, "grave": 41, "shift": 42, "backslash": 43,
      "comma": 51, "dot": 52, "slash": 53, "space": 57, "less": 86, "altgr": 100}
for _row, _first in (("qwertyuiop", 16), ("asdfghjkl", 30), ("zxcvbnm", 44)):
    for _n, _c in enumerate(_row):
        _K["k" + _c] = _first + _n
# A character on fr azerty: (mods, position). The positions are named after the US label.
_AZ = {" ": ((), "space"), "é": ((), "2"), "è": ((), "7"), "ç": ((), "9"), "à": ((), "0"),
       "ù": ((), "apostrophe"), "&": ((), "1"), '"': ((), "3"), "'": ((), "4"), "(": ((), "5"),
       "-": ((), "6"), "_": ((), "8"), ")": ((), "minus"), "=": ((), "equal"),
       ",": ((), "km"), ";": ((), "comma"), ":": ((), "dot"), "!": ((), "slash"),
       "?": (("shift",), "km"), ".": (("shift",), "comma"), "/": (("shift",), "dot"),
       "*": ((), "backslash"), "$": ((), "rbrace"), "\n": ((), "enter"),
       "%": (("shift",), "apostrophe"), "<": ((), "less"), ">": (("shift",), "less"),
       "\\": (("altgr",), "8"), "|": (("altgr",), "6"), "@": (("altgr",), "0"),
       "#": (("altgr",), "3"), "[": (("altgr",), "5"), "]": (("altgr",), "minus"),
       "{": (("altgr",), "4"), "}": (("altgr",), "equal")}
for _n, _d in enumerate("1234567890"):
    _AZ[_d] = (("shift",), _d)
_SWAP = {"a": "q", "q": "a", "z": "w", "w": "z", "m": "semicolon"}
for _c in "abcdefghijklmnopqrstuvwxyz":
    _pos = _SWAP.get(_c, "k" + _c)
    _pos = _pos if _pos in _K else "k" + _pos
    _AZ[_c] = ((), _pos)
    _AZ[_c.upper()] = (("shift",), _pos)
_NAMED = {"BackSpace": ((), "bs"), "Return": ((), "enter"), "Escape": ((), "esc"),
          "Tab": ((), "tab"), "eacute": ((), "2"), "agrave": ((), "0"),
          "dead_circumflex": ((), "lbrace")}

_UI = None


def _uinput():
    global _UI
    if _UI is not None:
        return _UI
    fd = os.open("/dev/uinput", os.O_WRONLY | os.O_NONBLOCK)
    fcntl.ioctl(fd, 0x40045564, EV_KEY)          # UI_SET_EVBIT
    for code in sorted(set(_K.values())):
        fcntl.ioctl(fd, 0x40045565, code)        # UI_SET_KEYBIT
    setup = struct.pack("HHHH80sI", 0x06, 0x1209, 0x7269, 1, b"rite-probe-keyboard", 0)
    fcntl.ioctl(fd, 0x405C5503, setup)           # UI_DEV_SETUP
    fcntl.ioctl(fd, 0x5501)                      # UI_DEV_CREATE
    time.sleep(1.0)  # the compositor has to adopt the device before its first key
    _UI = fd
    return fd


def _uinput_close():
    global _UI
    if _UI is not None:
        fcntl.ioctl(_UI, 0x5502)                 # UI_DEV_DESTROY
        os.close(_UI)
        _UI = None


def _emit(code, value):
    fd = _uinput()
    os.write(fd, struct.pack("llHHi", 0, 0, EV_KEY, code, value))
    os.write(fd, struct.pack("llHHi", 0, 0, EV_SYN, 0, 0))


def _chord(mods, pos, delay):
    for m in mods:
        _emit(_K[m], 1)
    _emit(_K[pos], 1)
    time.sleep(0.012)
    _emit(_K[pos], 0)
    for m in reversed(mods):
        _emit(_K[m], 0)
    time.sleep(delay)


def _parse_named(spec):
    *mods, key = spec.split("+")
    if key in _NAMED:
        base_mods, pos = _NAMED[key]
    else:
        base_mods, pos = _AZ[key.lower()]
    return tuple(mods) + base_mods, pos


def _page_sees_keys():
    """True when a lone Shift reaches the pinned terminal's textarea — proof that the active
    window is the probe's (WebKitGTK says no to document.hasFocus() in any case) AND that
    the key lands in xterm, not on the page's body: a Shift merely seen by the window let
    a burst of backspaces go nowhere."""
    js(f"(() => {{ const b = {term_expr()}; b.i.term.focus();"
       " if (!window.__probeKeys) { window.__probeKeys = { n: 0 };"
       " window.addEventListener('keydown', e => { if (e.target && e.target.classList"
       " && e.target.classList.contains('xterm-helper-textarea')) window.__probeKeys.n++; }, true); }"
       " return 1; })()")
    before = js("window.__probeKeys.n")
    _chord((), "shift", 0.15)
    ok = js("window.__probeKeys.n") > before
    if ok:  # and the textarea is the pinned terminal's, not another pane's
        ok = js(f"(() => {{ const b = {term_expr()}; return document.activeElement === b.i.term.textarea; }})()")
    return ok


def ukeys(*items, delay=0.05):
    """REAL keystrokes on the desktop, same items as keys()."""
    for attempt in range(3):
        activate()
        if _page_sees_keys():
            break
        time.sleep(1.0)
    else:
        raise RuntimeError("the probe's window does not get the keys: nothing typed")
    for it in items:
        if it.startswith("<") and it.endswith(">"):
            _chord(*_parse_named(it[1:-1]), delay)
        else:
            for ch in it:
                mods, pos = _AZ[ch]
                _chord(mods, pos, delay)
        # The user clicked elsewhere mid-burst: stop typing. Not right after a dead key,
        # which holds the next key — the Shift probe included — for its composition.
        if not it.startswith("<dead") and not (_page_sees_keys() or (time.sleep(0.6) or _page_sees_keys())):
            raise RuntimeError("focus left the probe's window: typing stopped")
    time.sleep(0.3)


def buffer_rows():
    return js(
        f"(() => {{ const b = {term_expr()}; if (!b) return null; const t = b.i.term;"
        " const buf = t.buffer.active; const out = [];"
        " for (let y = 0; y < t.rows; y++) { const l = buf.getLine(buf.viewportY + y);"
        "   out.push(l ? l.translateToString(true) : ''); }"
        " return out; })()"
    )


def wait_text(needle, timeout=20):
    deadline = time.time() + timeout
    while time.time() < deadline:
        rows = buffer_rows() or []
        if any(needle in r for r in rows):
            return True
        time.sleep(0.25)
    return False


def quiet(settle=0.6, timeout=15):
    """Wait until the buffer stops changing — a TUI that is still drawing is not a moment
    a screenshot can be judged at."""
    last, since = None, time.time()
    deadline = time.time() + timeout
    while time.time() < deadline:
        rows = buffer_rows()
        if rows != last:
            last, since = rows, time.time()
        elif time.time() - since >= settle:
            return rows
        time.sleep(0.1)
    return last


def capture_text():
    return js(f"(() => {{ const b = {term_expr()}; return b ? window.__RITE_DIAG__.capture(b.id) : null; }})()")


def geometry():
    return js(
        f"(() => {{ const b = {term_expr()}; if (!b) return null;"
        " const s = b.i.container.querySelector('.xterm-screen').getBoundingClientRect();"
        " return { x: s.left, y: s.top, w: s.width, h: s.height,"
        "   vw: window.innerWidth, vh: window.innerHeight, dpr: devicePixelRatio,"
        "   cols: b.i.term.cols, rows: b.i.term.rows,"
        "   cx: b.i.term.buffer.active.cursorX,"
        "   cy: b.i.term.buffer.active.baseY + b.i.term.buffer.active.cursorY - b.i.term.buffer.active.viewportY }; })()"
    )


def font_probe():
    """Which font the terminal really got, by measurement: a monospace font gives `i` and
    `W` the same advance. WebKitGTK resolves a family it does not have through fontconfig,
    and neither JetBrains Mono nor Fira Code is a given on a Linux desktop."""
    return js(
        f"(() => {{ const b = {term_expr()}; const row = b.i.container.querySelector('.xterm-rows');"
        " const s = document.createElement('span'); s.style.whiteSpace = 'pre';"
        " s.style.position = 'absolute'; s.style.visibility = 'hidden';"
        " s.style.letterSpacing = '0'; row.appendChild(s);"
        " const w = (t) => { s.textContent = t.repeat(40); return s.getBoundingClientRect().width / 40; };"
        " const r = { i: w('i'), W: w('W'), box: w('─'), dot: w('⏺'), star: w('✻'),"
        "   corner: w('⎿'), family: getComputedStyle(row).fontFamily,"
        "   cell: b.i.container.querySelector('.xterm-screen').getBoundingClientRect().width / b.i.term.cols };"
        " s.remove(); return r; })()"
    )


# ── pixels ───────────────────────────────────────────────────────────────────────
def locked():
    out = subprocess.run(["qdbus6", "org.freedesktop.ScreenSaver", "/ScreenSaver",
                          "org.freedesktop.ScreenSaver.GetActive"], capture_output=True, text=True).stdout
    return out.strip() == "true"


def wait_unlocked(limit=3600):
    """A locked session gives the activation to KWin's own lock screen, and no window of
    the probe's can be shot. Wait for the user rather than fail every checkpoint."""
    if not locked():
        return
    print("  (screen locked — waiting)", flush=True)
    deadline = time.time() + limit
    while locked():
        if time.time() > deadline:
            raise RuntimeError("the screen stayed locked")
        time.sleep(5)
    time.sleep(2)


def stamp():
    """Paint a 6x6 square of a fresh random colour in the page's top-left corner, outside
    the terminal, and return the colour. A screenshot is the probe's own, taken after this
    moment, only if it carries that colour there."""
    import random
    rgb = tuple(random.randrange(40, 216) for _ in range(3))
    js(
        "(async () => { let e = document.getElementById('rite-probe-stamp');"
        " if (!e) { e = document.createElement('div'); e.id = 'rite-probe-stamp';"
        "   e.style.cssText = 'position:fixed;left:0;top:0;width:6px;height:6px;z-index:2147483647;pointer-events:none';"
        "   document.body.appendChild(e); }"
        f" e.style.background = 'rgb({rgb[0]},{rgb[1]},{rgb[2]})';"
        " await new Promise(r => { requestAnimationFrame(() => requestAnimationFrame(r)); setTimeout(r, 250); });"
        " return 1; })()"
    )
    return rgb


def pixel(path, x, y):
    out = subprocess.run([MAGICK, path, "-format", f"%[fx:int(255*p{{{x},{y}}}.r)] %[fx:int(255*p{{{x},{y}}}.g)] %[fx:int(255*p{{{x},{y}}}.b)]", "info:"],
                         capture_output=True, text=True).stdout.split()
    return tuple(int(v) for v in out) if len(out) == 3 else None


def screenshot(path, g=None):
    """The probe's window, and only it. On KDE spectacle shoots the ACTIVE window, and a
    user working beside the probe can take the activation back between the request and the
    shot — which once produced a screenshot of their own screen. So every shot is proved:
    the page paints a fresh random colour in its corner first, and an image without that
    colour there, or not the page's own size, is deleted unread and retried.
    (`document.hasFocus()` would have been the obvious proof; WebKitGTK answers false.)"""
    activate()
    rgb = stamp()
    if BACKEND == "x11":
        activate()
        if os.path.exists(path):
            os.unlink(path)
        subprocess.run(["import", "-window", x11_window(), path], capture_output=True, timeout=20)
        if not os.path.exists(path):
            raise RuntimeError("import produced nothing")
        return path
    want = (round(g["vw"] * g["dpr"]), round(g["vh"] * g["dpr"])) if g else None
    wait_unlocked()
    for _ in range(6):
        activate()
        if os.path.exists(path):
            os.unlink(path)
        subprocess.run(["spectacle", "-b", "-n", "-a", "-e", "-S", "-o", path],
                       capture_output=True, timeout=20)
        for _ in range(40):
            if os.path.exists(path) and os.path.getsize(path) > 0:
                break
            time.sleep(0.1)
        time.sleep(0.2)
        ok = os.path.exists(path) and (want is None or image_size(path) == want)
        if ok:
            got = pixel(path, 2, 2)
            ok = got is not None and all(abs(a - b) <= 3 for a, b in zip(got, rgb))
        if ok:
            return path
        seen = None
        if os.path.exists(path):
            seen = (image_size(path), pixel(path, 2, 2))
            os.replace(path, path + ".refused.png")  # the last one stays, to be looked at
        time.sleep(0.5)
    raise RuntimeError("could not shoot the probe's own window (focus taken elsewhere?) "
                       f"want size={want} corner={rgb}, got size,corner={seen}")


def image_size(path):
    out = subprocess.run(["identify", "-format", "%w %h", path], capture_output=True, text=True).stdout
    w, h = out.split()
    return int(w), int(h)


def crop_box(path, g):
    """The terminal's rectangle in the screenshot. The window is captured without its
    decoration, so the client area is the image — but a webview may sit inside it with an
    offset, so the page's viewport is located from the image size, anchored bottom-left."""
    iw, ih = image_size(path)
    s = g["dpr"]
    ox = max(0, round((iw - g["vw"] * s) / 2))
    oy = max(0, round(ih - g["vh"] * s - ox))
    return (round(g["w"] * s) - 2, round(g["h"] * s) - 2,
            ox + round(g["x"] * s) + 1, oy + round(g["y"] * s) + 1)


def cursor_mask(g):
    """The cursor's cell, widened by one cell each way, in screenshot pixels relative to the
    terminal crop. Hiding the terminal to force a repaint takes the focus from xterm's
    textarea, and a blurred cursor is drawn hollow: the same screen, two different cells.
    That cell is masked from the comparison rather than fought."""
    s = g["dpr"]
    cw, ch = g["w"] / g["cols"], g["h"] / g["rows"]
    x0 = max(0, round((g["cx"] - 1) * cw * s) - 1)
    y0 = max(0, round((g["cy"] - 1) * ch * s) - 1)
    return x0, y0, x0 + round(3 * cw * s) + 2, y0 + round(3 * ch * s) + 2


def diff_pixels(a, b, box, out, mask):
    w, h, x, y = box
    geo = f"{w}x{h}+{x}+{y}"
    mx0, my0, mx1, my1 = mask
    masked = []
    for src in (a, b):
        dst = src + ".crop.png"
        # spectacle writes RGBA; with alpha left on, the mask's white reads `graya(255,…)`.
        subprocess.run([MAGICK, src, "-alpha", "off", "-crop", geo, "+repage", "-fill", "black",
                        "-draw", f"rectangle {mx0},{my0} {mx1},{my1}", dst], check=True)
        masked.append(dst)
    subprocess.run([MAGICK, masked[0], masked[1], "-compose", "difference", "-composite",
                    "-colorspace", "gray", "-threshold", "8%", out], check=True)
    for m in masked:
        os.unlink(m)
    return speckless_area(out)


SPECK = 4  # pixels; the smallest planted remnant in the selftest is ten times that


def speckless_area(mask_png):
    """White pixels of a difference mask, counting only connected regions of SPECK pixels
    or more. One antialiased pixel that rounds differently between two paints is not a
    remnant; a glyph is dozens of connected pixels."""
    r = subprocess.run([MAGICK, mask_png, "-define", "connected-components:verbose=true",
                        "-connected-components", "8", "null:"], capture_output=True, text=True)
    total = 0
    for line in r.stdout.splitlines():
        m = re.match(r"\s*\d+: \S+ \S+ (\d+) (\S+)", line)
        if not m:
            continue
        area, colour = int(m.group(1)), m.group(2)
        if re.match(r"(gray|srgb)a?\(255\b|white", colour) and area >= SPECK:
            total += area
    return total


OVERLAYS = ".xterm-helper-textarea, .composition-view, .xterm-decoration-container, .xterm-accessibility"


def overlay_state():
    """What sits over the rows without being one: the hidden textarea xterm types into, and
    the composition view it previews an input method in. Either one visible, with text, is a
    remnant that neither the buffer nor the row elements can show."""
    return js(
        f"(() => {{ const b = {term_expr()}; const c = b.i.container;"
        " const ta = c.querySelector('.xterm-helper-textarea'); const cv = c.querySelector('.composition-view');"
        " const st = ta ? getComputedStyle(ta) : null; const r = ta ? ta.getBoundingClientRect() : null;"
        " return { taLen: ta ? ta.value.length : null, taTail: ta ? ta.value.slice(-40) : null,"
        "   taOpacity: st ? st.opacity : null, taRect: r ? [r.left, r.top, r.width, r.height] : null,"
        "   cvActive: cv ? cv.classList.contains('active') : null, cvText: cv ? cv.textContent : null }; })()"
    )


def hide_overlays(on):
    js(
        f"(() => {{ const b = {term_expr()};"
        f" b.i.container.querySelectorAll({json.dumps(OVERLAYS)}).forEach(e => e.style.visibility = {json.dumps('hidden' if on else '')});"
        " return 1; })()"
    )
    time.sleep(0.3)


def dom_geometry():
    """Where the row elements sit, not what they say: the diagnostic compares text, and a
    row with the right text at the wrong height would pass it. Taken before shot A and
    after the repaint — the repaint (hide, show) can make xterm itself re-render, so if
    the geometry moved between them the stale screen was the DOM's, not WebKit's."""
    return js(
        f"(() => {{ const b = {term_expr()}; const c = b.i.container;"
        " const rows = c.querySelector('.xterm-rows'); const scr = c.querySelector('.xterm-screen');"
        " const r0 = scr.getBoundingClientRect(); const kids = Array.from(rows.children);"
        " const tops = kids.map(k => Math.round((k.getBoundingClientRect().top - r0.top) * 100) / 100);"
        " const chain = []; for (let n = rows; n && n !== c.parentElement; n = n.parentElement) {"
        "   const cs = getComputedStyle(n); chain.push([n.className.toString().slice(0, 40), cs.transform, n.scrollTop, cs.top]); }"
        " return { screenTop: Math.round(r0.top * 100) / 100, tops, chain, ydisp: b.i.term.buffer.active.viewportY }; })()"
    )


def repaint():
    """Make WebKit repaint every pixel of the terminal from the DOM, changing nothing."""
    js(
        f"(async () => {{ const b = {term_expr()}; const s = b.i.container.querySelector('.xterm-screen');"
        # Bounded: WebKit stops animation frames for a window it considers hidden, and an
        # unanswered frame would hang the agent, which runs one expression at a time.
        " const f = () => new Promise(r => { requestAnimationFrame(() => requestAnimationFrame(r)); setTimeout(r, 250); });"
        " s.style.visibility = 'hidden'; await f();"
        " document.querySelectorAll('.rite-probe-stale').forEach(e => e.remove());"
        " s.style.visibility = ''; await f();"
        " b.i.term.focus(); await f(); return 1; })()"
    )
    time.sleep(0.35)


# ── the report ───────────────────────────────────────────────────────────────────
RESULTS = []
# ImageMagick 7 is `magick`; the bench image's 6 only has `convert`.
MAGICK = "magick" if shutil.which("magick") else "convert"
XVFB_SIZE = (1600, 1000)


def checkpoint(label):
    """Read the three layers at one moment, and say which one, if any, holds a remnant."""
    rows_before = quiet()
    cap = capture_text() or ""
    g = geometry()
    geo_a = dom_geometry()
    a = screenshot(os.path.join(OUT, f"{label}.a.png"), g)
    rows_mid = buffer_rows()
    repaint()
    geo_b = dom_geometry()
    b = screenshot(os.path.join(OUT, f"{label}.b.png"), g)
    rows_after = buffer_rows()
    ov = overlay_state()
    hide_overlays(True)
    c = screenshot(os.path.join(OUT, f"{label}.c.png"), g)
    hide_overlays(False)
    # Hiding xterm's textarea took its focus; a real key sent next would go nowhere.
    js(f"(() => {{ const b = {term_expr()}; b.i.term.focus(); return 1; }})()")

    m = re.search(r"LAYER 2: (\d+) row", cap)
    layer2 = int(m.group(1)) if m else 0
    moved = not (rows_before == rows_mid == rows_after == buffer_rows())
    box, mask = crop_box(a, g), cursor_mask(g)
    px = diff_pixels(a, b, box, os.path.join(OUT, f"{label}.diff.png"), mask)
    # B against C: the same fresh paint, with and without what lies over the rows.
    opx = diff_pixels(b, c, box, os.path.join(OUT, f"{label}.overlay.png"), mask)

    # Every finding, not the first: a remnant in one layer must not hide one in another.
    found = []
    if layer2:
        found.append(f"LAYER2({layer2})")
    if px > 0:
        found.append(f"LAYER3({px}px)")
    if opx > 0:
        found.append(f"OVERLAY({opx}px)")
    if geo_a != geo_b:
        found.append("GEOM")  # the DOM's own layout changed across the repaint
    if moved:
        verdict = "UNSTABLE"  # the terminal changed under the screenshots; nothing to judge
    else:
        verdict = "+".join(found) or "clean"
    cap += "\n--- overlays ---\n" + json.dumps(ov) + "\n"
    cap += "--- dom geometry: before A | after repaint ---\n" + json.dumps(geo_a) + "\n" + json.dumps(geo_b) + "\n"
    if moved:  # what changed under the screenshots, so an UNSTABLE can be read
        end = buffer_rows() or []
        cap += "--- moved: row | before | after ---\n" + "".join(
            f"{i:4} | {x} | {y}\n" for i, (x, y) in enumerate(zip(rows_before or [], end)) if x != y)
    with open(os.path.join(OUT, f"{label}.capture.txt"), "w") as f:
        f.write(cap)
    if verdict in ("clean", "UNSTABLE"):
        # Keep the evidence only where there is something to look at.
        for suffix in (".a.png", ".b.png", ".c.png", ".diff.png", ".overlay.png"):
            p = os.path.join(OUT, label + suffix)
            if verdict == "clean" and os.path.exists(p) and not os.environ.get("RITE_PROBE_KEEPPNG"):
                os.unlink(p)
    RESULTS.append((label, verdict, f"{g['cols']}x{g['rows']} dpr={g['dpr']}"))
    print(f"  {verdict:<16} {label}   {g['cols']}x{g['rows']}  ta={ov['taLen']} cv={ov['cvActive']}", flush=True)
    return verdict


# ── app lifecycle ────────────────────────────────────────────────────────────────
WORK = None
APP = None


def launch():
    global WORK, APP
    WORK = tempfile.mkdtemp(prefix="rite-probe.")
    dist = os.path.join(WORK, "dist")
    shutil.copytree(os.path.join(REPO, "apps", "desktop", "dist"), dist)
    shutil.copy(os.path.join(BENCH, "agent.js"), os.path.join(dist, "agent.js"))
    idx = os.path.join(dist, "index.html")
    html = open(idx).read()
    assert "</body>" in html
    open(idx, "w").write(html.replace("</body>", '<script src="/agent.js"></script></body>'))

    share = os.path.join(WORK, "share")
    os.makedirs(os.path.join(share, "rite"))
    os.makedirs(os.path.join(WORK, "config"))
    with open(os.path.join(share, "rite", "device.json"), "w") as f:
        json.dump({"rite.terminalDiag": "1"}, f)

    # Not this session's Claude Code markers: a claude started inside the probe would take
    # itself for a child session and run differently from the one the user runs.
    env = {k: v for k, v in os.environ.items() if not k.startswith(("CLAUDE", "ANTHROPIC"))}
    env.update({
        "XDG_DATA_HOME": share,
        "XDG_CONFIG_HOME": os.path.join(WORK, "config"),
        "RITE_WEB_DIR": dist,
        "RITE_APP_ID": APP_ID,
        "RUST_LOG": "warn",
    })
    # Candidate fixes that are settings, not code: K=V pairs for the binary alone.
    for pair in filter(None, os.environ.get("RITE_PROBE_APPENV", "").split(",")):
        k, _, v = pair.partition("=")
        env[k] = v
        print(f"appenv {k}={v}", flush=True)
    binary = os.environ.get("RITE_PROBE_BIN") or os.path.join(REPO, "target", "debug", "rite")
    APP = subprocess.Popen([binary], env=env, stdout=open(os.path.join(WORK, "rite.log"), "w"),
                           stderr=subprocess.STDOUT)
    if not _hello.wait(40):
        raise RuntimeError(f"the page agent never reported in; see {WORK}/rite.log")
    for _ in range(50):
        if js("!!window.__RITE_DIAG__"):
            break
        time.sleep(0.2)
    else:
        raise RuntimeError("no __RITE_DIAG__: the preference did not reach the page")
    # A candidate fix, tried without a rebuild: CSS put into the page before any terminal.
    if os.environ.get("RITE_PROBE_CSS"):
        js("(() => { const s = document.createElement('style'); s.id = 'rite-probe-css';"
           f" s.textContent = {json.dumps(os.environ['RITE_PROBE_CSS'])}; document.head.appendChild(s); return 1; }})()")
        print(f"css {os.environ['RITE_PROBE_CSS']}", flush=True)


def stop():
    _uinput_close()
    _pointer_close()
    if APP and APP.poll() is None:
        APP.send_signal(signal.SIGTERM)
        try:
            APP.wait(5)
        except subprocess.TimeoutExpired:
            APP.kill()
    if WORK and not os.environ.get("RITE_PROBE_KEEP"):
        shutil.rmtree(WORK, ignore_errors=True)


def click_text(label):
    return js(
        "(() => { const b = Array.from(document.querySelectorAll('button'))"
        f".find(b => b.textContent.trim() === {json.dumps(label)});"
        " if (!b) return false; b.click(); return true; })()"
    )


def open_terminal():
    before = js(f"{ACTIVE}.getAllSessionIds()")
    js("(() => { window.__probeSid = null; return 1; })()")
    if not click_text("Terminal"):
        raise RuntimeError("no Terminal button")
    for _ in range(60):
        new = [i for i in js(f"{ACTIVE}.getAllSessionIds()") if i not in before]
        if new and js(f"(() => {{ const i = {ACTIVE}.get({json.dumps(new[0])}); return !!(i && i.container && i.container.isConnected); }})()"):
            break
        time.sleep(0.25)
    else:
        raise RuntimeError("the terminal never appeared")
    # Pin it, and keep the last bytes each terminal sends to its shell: where real keys
    # went is then a fact, not a guess.
    js("(() => { window.__probeSid = " + json.dumps(new[0]) + "; window.__probeIn = window.__probeIn || {};"
       f" const i = {ACTIVE}.get(window.__probeSid);"
       " i.term.onData(d => { const k = window.__probeSid; window.__probeIn[k] = ((window.__probeIn[k] || '') + d).slice(-200); });"
       " i.term.focus(); return 1; })()")
    # A blinking cursor is two different screenshots of the same screen.
    js(f"(() => {{ for (const id of {ACTIVE}.getAllSessionIds()) {ACTIVE}.get(id).term.options.cursorBlink = false; return 1; }})()")
    quiet(1.0)
    print("  font " + json.dumps(font_probe()), flush=True)


def into_shell(shell):
    """Replace the pane's shell with `shell`, with the user's own configuration: the probe
    runs on a private XDG_CONFIG_HOME, which fish reads its config from."""
    home = os.path.expanduser("~")
    send(f"exec env XDG_CONFIG_HOME={home}/.config XDG_DATA_HOME={home}/.local/share {shell}\r")
    time.sleep(2.5)
    quiet(1.0)


# ── scenarios ────────────────────────────────────────────────────────────────────
SIZES = [("small", "normal", 820, 600), ("medium", "normal", 1200, 800),
         ("max", "max", None, None), ("full", "fullscreen", None, None)]
if os.environ.get("RITE_PROBE_SIZES"):  # e.g. "medium,full": a shorter run while iterating
    SIZES = [z for z in SIZES if z[0] in os.environ["RITE_PROBE_SIZES"].split(",")]


def scenario_shell(shell):
    """A plain shell: typing and erasing, a line longer than the pane, a screenful of
    output scrolling past, a clear — at every window size."""
    open_terminal()
    into_shell(shell)
    for name, mode, w, h in SIZES:
        set_window(mode, w, h)
        tag = f"{shell}-{name}"
        send("echo the quick brown fox jumps over the lazy dog", per_char=0.02)
        send("\x7f" * 20, per_char=0.03)
        send("cat dog\r", per_char=0.02)
        checkpoint(f"{tag}-typed-erased")
        send("printf '%.0sabcdefghij' $(seq 1 40); echo\r")
        checkpoint(f"{tag}-long-line")
        send("seq 1 3000\r")
        checkpoint(f"{tag}-scrolled")
        send("for i in $(seq 1 30); do printf 'line %s \\033[K\\r' $i; sleep 0.02; done; echo\r")
        checkpoint(f"{tag}-overwrite-in-place")
        send("clear\r")
        checkpoint(f"{tag}-cleared")


def scenario_claude(shell):
    """Claude Code's TUI, where the remnants are reported most. Its input box is typed into,
    filled with newlines, erased, and the window resized under it — and never submitted:
    nothing here sends a prompt."""
    open_terminal()
    into_shell(shell)
    send(f"cd {REPO} && claude\r")
    if not wait_text("\u276f", 40):  # the input box's prompt, ❯
        RESULTS.append((f"claude-{shell}", "NO-TUI", ""))
        print("  NO-TUI           claude did not draw its input box", flush=True)
        return
    quiet(2.0)
    for name, mode, w, h in SIZES:
        set_window(mode, w, h)
        tag = f"claude-{shell}-{name}"
        quiet(1.5)
        checkpoint(f"{tag}-idle")
        send("explain how the terminal pool keeps xterm instances across remounts", per_char=0.03)
        checkpoint(f"{tag}-typed")
        send("\x7f" * 70, per_char=0.02)
        checkpoint(f"{tag}-erased")
        # Ctrl+J is a newline in the input box; in an EMPTY box it is the reported trigger.
        for i in range(4):
            send("\n", per_char=0.15)
        checkpoint(f"{tag}-empty-newlines")
        send("\x7f" * 4, per_char=0.1)
        send("une phrase accentuée : déjà, où, ça", per_char=0.03)
        checkpoint(f"{tag}-accented")
        send("\x15")  # clear the line; Escape twice would ask to rewind
        send("\x7f" * 60, per_char=0.01)
        checkpoint(f"{tag}-cleared-input")
    send("\x03")
    time.sleep(0.4)
    send("\x03")
    time.sleep(1.0)


def scenario_peek():
    """Print what a pane shows after starting claude — for when the TUI scenarios cannot
    find its input box."""
    open_terminal()
    into_shell("bash")
    send(f"cd {REPO} && claude\r")
    time.sleep(20)
    for r in buffer_rows() or []:
        print("  |" + r)
    send("\x03")
    time.sleep(0.4)
    send("\x03")


def scenario_window():
    """The window control alone: every size, and the grid each one produced."""
    open_terminal()
    for name, mode, w, h in SIZES:
        set_window(mode, w, h)
        g = geometry()
        print(f"  {name:<7} viewport {g['vw']}x{g['vh']}  grid {g['cols']}x{g['rows']}", flush=True)


def scenario_smoke():
    """One terminal, one checkpoint: the plumbing, before the long runs."""
    open_terminal()
    send("echo probe-ok\r")
    wait_text("probe-ok")
    checkpoint("smoke")


def scenario_selftest():
    """The detector, broken on purpose. A checkpoint that cannot see a planted remnant
    proves nothing by coming back clean.

    PIXELS: two glyphs are painted over the terminal in an element the repaint step
    removes — exactly what a stale paint looks like to the comparison: there in the first
    screenshot, gone once WebKit redraws from the DOM. Buffer and DOM rows are untouched.
    DOM: one row element is rewritten and the buffer is left alone, as a renderer that
    skipped a row would leave it."""
    open_terminal()
    send("echo selftest-row\r")
    wait_text("selftest-row")
    ok_px = True
    # At every size: the crop is computed from the window's geometry, and a crop that is
    # right at one size and off at another would be blind exactly where it is off. The
    # plant goes near the far corner, which a shifted crop loses first.
    for name, mode, w, h in SIZES:
        set_window(mode, w, h)
        quiet()
        js(
            f"(() => {{ const b = {term_expr()}; const s = b.i.container.querySelector('.xterm-screen');"
            " const e = document.createElement('div'); e.className = 'rite-probe-stale';"
            " e.textContent = 'XX'; e.style.cssText = 'position:absolute;right:30px;bottom:30px;color:#fff;"
            "font:14px monospace;z-index:10;pointer-events:none'; s.appendChild(e); return 1; })()"
        )
        ok_px = "LAYER3" in checkpoint(f"selftest-planted-pixels-{name}") and ok_px
    set_window("normal", 1200, 800)
    send("clear; echo selftest-row\r")
    wait_text("selftest-row")
    quiet()
    js(
        f"(() => {{ const b = {term_expr()}; const rows = b.i.container.querySelector('.xterm-rows');"
        " const r = Array.from(rows.children).find(e => e.textContent.trim() === 'selftest-row');"
        " r.textContent = 'selftest-rowXX'; return 1; })()"
    )
    v2 = checkpoint("selftest-planted-dom")
    ok_dom = "LAYER2" in v2
    # OVERLAY: the composition view shown with text, the way an input method that never
    # finished would leave it. Rows and buffer agree; only the overlay detector can see it.
    send("clear\r")
    quiet()
    js(
        f"(() => {{ const b = {term_expr()}; const cv = b.i.container.querySelector('.composition-view');"
        " cv.textContent = 'ghost'; cv.classList.add('active'); cv.style.left = '20px'; cv.style.top = '40px'; return 1; })()"
    )
    ok_ov = "OVERLAY" in checkpoint("selftest-planted-overlay")
    js(
        f"(() => {{ const b = {term_expr()}; const cv = b.i.container.querySelector('.composition-view');"
        " cv.textContent = ''; cv.classList.remove('active'); return 1; })()"
    )
    v3 = checkpoint("selftest-control")
    RESULTS[:] = [r for r in RESULTS if not r[0].startswith("selftest")]
    for name, ok in (("pixels caught", ok_px), ("dom caught", ok_dom), ("overlay caught", ok_ov),
                     ("control clean", v3 == "clean")):
        RESULTS.append((f"selftest {name}", "pass" if ok else "ERROR detector blind", ""))
        print(f"  {'pass' if ok else 'BLIND'}  {name}", flush=True)


def scenario_realkeys(shell):
    """REAL keys into a shell (X11 backend): plain words, directly typed and dead-key
    accents, Shift+Return, erasing — long stretches with no Enter, since xterm's hidden
    textarea only empties on Enter, Ctrl+C or blur and the IME guard only on a commit."""
    open_terminal()
    into_shell(shell)
    js(f"(() => {{ const b = {term_expr()}; b.i.term.focus(); return 1; }})()")
    for name, mode, w, h in SIZES:
        set_window(mode, w, h)
        tag = f"keys-{shell}-{name}"
        keys("echo the quick brown fox ")
        checkpoint(f"{tag}-typed")
        keys("d", "<eacute>", "j", "<agrave>", " ", "<dead_circumflex>", "o", "ter ", "<dead_circumflex>", "e", "tre")
        checkpoint(f"{tag}-accents")
        keys(*["<BackSpace>"] * 12)
        checkpoint(f"{tag}-erased")
        keys("<shift+Return>", "<shift+Return>")
        checkpoint(f"{tag}-shift-return")
        keys("<ctrl+u>", "printf 'ligne %s\\n' 1 2 3", "<Return>")
        checkpoint(f"{tag}-ran")
        keys("<ctrl+l>")
        checkpoint(f"{tag}-cleared")


def claude_box(shell):
    """A pane with claude in `shell`, at its input box; False when the box never came."""
    open_terminal()
    into_shell(shell)
    send(f"cd {REPO} && claude\r")
    if not wait_text("\u276f", 40):  # the input box's prompt, ❯
        print("  NO-TUI           claude did not draw its input box", flush=True)
        return False
    quiet(2.0)
    return True


def claude_quit():
    send("\x03")
    time.sleep(0.4)
    send("\x03")
    time.sleep(1.0)


def box_text():
    """What Claude's input box holds: the last row that starts with its prompt, ❯, without
    the prompt. The placeholder it shows when empty (`Try "…"`) counts as empty."""
    rows = [r for r in (buffer_rows() or []) if r.startswith("\u276f")]
    if not rows:
        return None
    t = rows[-1][1:].replace("\xa0", " ").strip()
    return "" if t.startswith('Try "') else t


def assert_box_empty(tag):
    """Raise unless the box is provably empty — the gate in front of every key that would
    submit. A Return meant for an empty box once landed on typed text and sent it."""
    t = box_text()
    if t != "":
        raise RuntimeError(f"{tag}: box not empty ({t!r}); no Return sent;"
                           f" last bytes to the shell {js('window.__probeIn')!r}")


def scenario_claude_keys(shell):
    """Claude's input box with REAL keys — the path the user's own keys take, through the
    hidden textarea and the IME guard, which term.input() skips. Never submitted: newlines
    are Ctrl+J, and Shift+Return (which sends a plain CR here) only ever hits an EMPTY box,
    where it submits nothing."""
    if not claude_box(shell):
        RESULTS.append((f"ckeys-{shell}", "NO-TUI", ""))
        return
    for name, mode, w, h in SIZES:
        set_window(mode, w, h)
        tag = f"ckeys-{shell}-{name}"
        quiet(1.5)
        keys("explain how the pool keeps each xterm alive")
        checkpoint(f"{tag}-typed")
        keys(*["<BackSpace>"] * 44, delay=0.02)
        checkpoint(f"{tag}-erased")
        assert_box_empty(f"{tag}-erased")
        keys("<shift+Return>", delay=0.3)
        assert_box_empty(f"{tag}-shift-return")
        keys("<shift+Return>", delay=0.3)
        checkpoint(f"{tag}-empty-shift-return")
        keys("<ctrl+j>", "<ctrl+j>", "<ctrl+j>", delay=0.2)
        quiet(6.0, 30)  # a multi-line box shows "ctrl+g to edit in nano" for a few seconds
        checkpoint(f"{tag}-empty-ctrl-j")
        keys(*["<BackSpace>"] * 3, delay=0.1)
        keys("d", "<eacute>", "j", "<agrave>", " ", "<dead_circumflex>", "etre, ", "<dead_circumflex>", "oter")
        checkpoint(f"{tag}-accents")
        keys("<ctrl+j>", "ligne deux", "<ctrl+j>")
        quiet(6.0, 30)
        checkpoint(f"{tag}-multiline")
        keys("<ctrl+u>", "<ctrl+u>", "<ctrl+u>", delay=0.1)
        keys(*["<BackSpace>"] * 30, delay=0.01)
        checkpoint(f"{tag}-cleared")
    claude_quit()


PROMPTS = [
    ("short", "reponds juste le mot ok, sans aucun outil"),
    ("tool", "lis README.md et donne seulement son titre, en une ligne"),
]


def scenario_claude_answer(shell):
    """REAL answers: two minimal prompts on the user's account, typed with real keys —
    the spinner, the ⏺ lines and a tool's ⎿ block are Claude's, not a replay. Each answer
    is judged where it was drawn, then after the window is resized under it."""
    if not claude_box(shell):
        RESULTS.append((f"answer-{shell}", "NO-TUI", ""))
        return
    set_window("normal", 1200, 800)
    for name, prompt in PROMPTS:
        tag = f"answer-{shell}-{name}"
        before = len([r for r in (buffer_rows() or []) if r.startswith(("\u23fa", "\u25cf"))])
        assert_box_empty(f"{tag}-before")
        keys(prompt, delay=0.03)
        if box_text() != prompt:
            raise RuntimeError(f"{tag}: the box holds {box_text()!r}, not the prompt; nothing sent")
        keys("<Return>")
        deadline = time.time() + 120
        while time.time() < deadline:
            rows = buffer_rows() or []
            if len([r for r in rows if r.startswith(("\u23fa", "\u25cf"))]) > before and not any(
                    "esc to interrupt" in r for r in rows):
                break
            time.sleep(1.0)
        else:
            RESULTS.append((tag, "NO-ANSWER", ""))
            print(f"  NO-ANSWER        {tag}", flush=True)
            continue
        quiet(2.0, 30)
        checkpoint(f"{tag}-drawn")
        for size, mode, w, h in SIZES:
            set_window(mode, w, h)
            quiet(1.5, 30)
            checkpoint(f"{tag}-{size}")
        set_window("normal", 1200, 800)
        quiet(1.5, 30)
    claude_quit()


PASTE = "première ligne collée — déjà vu ✻ ⎿\nseconde ligne, plus longue que la première : où ça ?"


def klipper(method, *args):
    return subprocess.run(["qdbus6", "org.kde.klipper", "/klipper", f"org.kde.klipper.klipper.{method}", *args],
                          capture_output=True, text=True).stdout.rstrip("\n")


def scenario_paste():
    """The clipboard, pasted with the real chord into a shell prompt and into Claude's box.
    The user's clipboard text is put back afterwards (text only: an image held there is
    not)."""
    saved = klipper("getClipboardContents")
    try:
        klipper("setClipboardContents", PASTE)
        open_terminal()
        into_shell("bash")
        for name, mode, w, h in SIZES[:2] + SIZES[3:]:
            set_window(mode, w, h)
            keys("<ctrl+shift+v>")
            checkpoint(f"paste-bash-{name}")
            keys("<ctrl+c>")
        send(f"cd {REPO} && claude\r")
        if not wait_text("\u276f", 40):
            RESULTS.append(("paste-claude", "NO-TUI", ""))
            return
        quiet(2.0)
        for name, mode, w, h in SIZES[:2] + SIZES[3:]:
            set_window(mode, w, h)
            keys("<ctrl+shift+v>")
            quiet(1.0)
            checkpoint(f"paste-claude-{name}")
            keys("<ctrl+u>", "<ctrl+u>", "<ctrl+u>", delay=0.1)
            keys(*["<BackSpace>"] * 20, delay=0.01)
            checkpoint(f"paste-claude-{name}-cleared")
        claude_quit()
    finally:
        klipper("setClipboardContents", saved)


def scenario_glyphs():
    """The shapes of a Claude answer (tui-glyphs.py), phase by phase, at every size."""
    open_terminal()
    into_shell("bash")
    script = os.path.join(BENCH, "tui-glyphs.py")
    for name, mode, w, h in SIZES:
        set_window(mode, w, h)
        for phase in ("spinner", "tools", "frame", "region", "overwrite"):
            send(f"clear; python3 {script} {phase}\r")
            time.sleep(1.0)
            checkpoint(f"glyphs-{name}-{phase}")


# ── soak: a long, seeded, mixed session ──────────────────────────────────────────
# Hours of what a person does, not minutes of one gesture: a real conversation in
# Claude's TUI, shells side by side in split panes, a second tab to leave and come back
# to, the wheel and a selection with a real pointer, the window resized — sometimes
# while Claude is still answering. Every step ends on a checkpoint. The seed and each
# step go to soak.log, so a finding can be replayed.
import random

EV_REL, EV_ABS = 2, 3
BTN_LEFT, REL_WHEEL, ABS_X, ABS_Y = 0x110, 0x08, 0x00, 0x01
ABS_MAX = 65535
_PTR = None
_OFFSET = None  # screen minus page coordinates, measured, not assumed


def _pointer():
    """A uinput absolute pointer with a wheel and a left button — the shape of a VM's
    USB tablet, which libinput maps onto the whole output."""
    global _PTR
    if _PTR is not None:
        return _PTR
    fd = os.open("/dev/uinput", os.O_WRONLY | os.O_NONBLOCK)
    for ev in (EV_KEY, EV_REL, EV_ABS):
        fcntl.ioctl(fd, 0x40045564, ev)              # UI_SET_EVBIT
    fcntl.ioctl(fd, 0x40045565, BTN_LEFT)            # UI_SET_KEYBIT
    fcntl.ioctl(fd, 0x40045566, REL_WHEEL)           # UI_SET_RELBIT
    for code in (ABS_X, ABS_Y):
        fcntl.ioctl(fd, 0x40045567, code)            # UI_SET_ABSBIT
        fcntl.ioctl(fd, 0x401C5504, struct.pack("Hxxiiiiii", code, 0, 0, ABS_MAX, 0, 0, 0))  # UI_ABS_SETUP
    setup = struct.pack("HHHH80sI", 0x03, 0x1209, 0x7270, 1, b"rite-probe-pointer", 0)
    fcntl.ioctl(fd, 0x405C5503, setup)               # UI_DEV_SETUP
    fcntl.ioctl(fd, 0x5501)                          # UI_DEV_CREATE
    time.sleep(1.0)
    _PTR = fd
    return fd


def _pointer_close():
    global _PTR
    if _PTR is not None:
        fcntl.ioctl(_PTR, 0x5502)
        os.close(_PTR)
        _PTR = None


def _pev(etype, code, value):
    os.write(_pointer(), struct.pack("llHHi", 0, 0, etype, code, value))


def _psyn():
    _pev(EV_SYN, 0, 0)


SCREEN = (1920, 1080)


def _move_screen(x, y):
    _pev(EV_ABS, ABS_X, round(x / SCREEN[0] * ABS_MAX))
    _pev(EV_ABS, ABS_Y, round(y / SCREEN[1] * ABS_MAX))
    _psyn()
    time.sleep(0.05)


def calibrate():
    """Where the page sits on the screen: the pointer is put at a known screen point and
    the page says where it saw it. Redone after every window change."""
    global _OFFSET
    js("(() => { if (!window.__probePtr) { window.__probePtr = {x: -1, y: -1};"
       " window.addEventListener('mousemove', e => { window.__probePtr = {x: e.clientX, y: e.clientY}; }, true); }"
       " window.__probePtr = {x: -1, y: -1}; return 1; })()")
    for sx, sy in ((400, 400), (420, 410)):  # two points: a move, then a measured move
        _move_screen(sx, sy)
        time.sleep(0.15)
    p = js("window.__probePtr")
    if not p or p["x"] < 0:
        raise RuntimeError("the pointer does not reach the probe's page")
    _OFFSET = (420 - p["x"], 410 - p["y"])


def move_page(x, y):
    if _OFFSET is None:
        calibrate()
    _move_screen(x + _OFFSET[0], y + _OFFSET[1])


def click_page(x, y):
    move_page(x, y)
    _pev(EV_KEY, BTN_LEFT, 1); _psyn(); time.sleep(0.04)
    _pev(EV_KEY, BTN_LEFT, 0); _psyn(); time.sleep(0.2)


def wheel(notches):
    """Positive scrolls back (up), negative toward the bottom."""
    for _ in range(abs(notches)):
        _pev(EV_REL, REL_WHEEL, 1 if notches > 0 else -1); _psyn()
        time.sleep(0.04)
    time.sleep(0.3)


def drag_page(x0, y0, x1, y1, steps=12):
    move_page(x0, y0)
    _pev(EV_KEY, BTN_LEFT, 1); _psyn(); time.sleep(0.05)
    for i in range(1, steps + 1):
        move_page(x0 + (x1 - x0) * i / steps, y0 + (y1 - y0) * i / steps)
    _pev(EV_KEY, BTN_LEFT, 0); _psyn(); time.sleep(0.3)


def rect_of(expr):
    return js(f"(() => {{ const e = {expr}; if (!e) return null; const r = e.getBoundingClientRect();"
              " return {x: r.left, y: r.top, w: r.width, h: r.height}; })()")


def click_el(expr):
    r = rect_of(expr)
    if not r or r["w"] <= 0:
        return False
    click_page(r["x"] + r["w"] / 2, r["y"] + r["h"] / 2)
    return True


def pane_rect(sid):
    return rect_of(f"(() => {{ const i = {ACTIVE}.get({json.dumps(sid)});"
                   " return i && i.container && i.container.isConnected ? i.container.querySelector('.xterm-screen') : null; })()")


def bottom_rows(sid=None):
    """The last screenful of the buffer, wherever the viewport is scrolled to."""
    who = f"{ACTIVE}.get({json.dumps(sid)})" if sid else f"({term_expr()}).i"
    return js(
        f"(() => {{ const i = {who}; if (!i) return null; const t = i.term; const buf = t.buffer.active;"
        " const out = []; for (let y = 0; y < t.rows; y++) { const l = buf.getLine(buf.baseY + y);"
        " out.push(l ? l.translateToString(true) : ''); } return out; })()"
    )


class Soak:
    def __init__(self, minutes, seed):
        self.deadline = time.time() + minutes * 60
        self.rng = random.Random(seed)
        self.seed = seed
        self.log = open(os.path.join(OUT, "soak.log"), "a")
        self.panes = {}      # sid -> "claude" | shell name
        self.claude = None
        self.tab_b = None
        self.step = 0
        self.turn = 0
        self.shells = [s for s in ("bash", "fish", "zsh", "dash") if shutil.which(s)]

    def note(self, what):
        line = f"{time.strftime('%H:%M:%S')} #{self.step} {what}"
        self.log.write(line + "\n")
        self.log.flush()
        print(f"  · {what}", flush=True)

    def pin(self, sid):
        js(f"(() => {{ window.__probeSid = {json.dumps(sid)}; return 1; }})()")

    def focus(self, sid):
        """Focus a pane the way a person does: a click inside it, with the real pointer."""
        self.pin(sid)
        r = pane_rect(sid)
        if not r:
            return False
        click_page(r["x"] + r["w"] - 12, r["y"] + 6)  # top-right cell: a click, not a selection
        return True

    def check(self, what):
        self.step += 1
        label = f"soak-{self.step:04d}-{re.sub(r'[^a-z0-9]+', '-', what.lower())[:40].strip('-')}"
        v = checkpoint(label)
        self.log.write(f"    -> {v} {label}\n")
        self.log.flush()
        return v

    # ── panes ──
    def new_sid(self, before):
        for _ in range(60):
            new = [i for i in js(f"{ACTIVE}.getAllSessionIds()") if i not in before]
            if new and pane_rect(new[0]):
                return new[0]
            time.sleep(0.25)
        return None

    def split(self):
        if not self.claude or len([p for p in self.panes if pane_rect(p)]) >= 3:
            return
        src = self.rng.choice([p for p in self.panes if pane_rect(p)])
        self.pin(src)
        kind = self.rng.choice(["vertical", "horizontal"])
        before = js(f"{ACTIVE}.getAllSessionIds()")
        title = "Split vertical" if kind == "vertical" else "Split horizontal"
        ok = click_el(f"(() => {{ const i = {ACTIVE}.get({json.dumps(src)}); let n = i.container;"
                      " while (n && !n.querySelector('[title^=\"" + title + "\"]')) n = n.parentElement;"
                      " return n ? n.querySelector('[title^=\"" + title + "\"]') : null; })()")
        sid = self.new_sid(before) if ok else None
        if not sid:
            self.note(f"split {kind}: no new pane")
            return
        self.pin(sid)
        shell = self.rng.choice(self.shells)
        into_shell(shell)
        self.panes[sid] = shell
        self.note(f"split {kind} -> {shell}")
        self.check(f"split-{kind}-{shell}")

    def close_one(self):
        shells = [p for p, k in self.panes.items() if k != "claude" and p != self.tab_b and pane_rect(p)]
        if len(shells) < 2:
            return
        sid = self.rng.choice(shells)
        self.pin(sid)
        send("exit\r")
        time.sleep(1.5)
        self.panes.pop(sid, None)
        self.pin(self.claude)
        self.note("closed a shell pane")
        self.check("closed-pane")

    def tabs(self):
        return js("(() => Array.from(document.querySelectorAll('*')).filter(e => {"
                  " const r = e.getBoundingClientRect(); return r.top > 50 && r.top < 110 && r.height < 40"
                  " && e.children.length <= 3 && /^Local Terminal/.test(e.textContent.trim()); })"
                  ".map(e => { const r = e.getBoundingClientRect(); return {x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width}; })"
                  ".sort((a, b) => a.x - b.x))()")

    def tab_swap(self):
        """Leave the conversation's tab and come back: the pool detaches and re-attaches
        an xterm that kept running — the remount it exists to survive."""
        if self.tab_b is None:
            before = js(f"{ACTIVE}.getAllSessionIds()")
            if not click_text("Terminal"):
                return
            sid = self.new_sid(before)
            if not sid:
                return
            self.tab_b = sid
            self.pin(sid)
            into_shell(self.rng.choice(self.shells))
            self.panes[sid] = "tab-b"
            self.note("opened tab B")
        else:
            tabs = [t for t in self.tabs() if t["w"] > 40]
            if len(tabs) < 2:
                self.note("tab swap: tabs not found")
                return
            click_page(tabs[-1]["x"], tabs[-1]["y"])
            self.pin(self.tab_b)
        self.shell_action(self.tab_b, self.panes.get(self.tab_b, "bash"))
        tabs = [t for t in self.tabs() if t["w"] > 40]
        click_page(tabs[0]["x"], tabs[0]["y"])
        time.sleep(0.8)
        self.pin(self.claude)
        self.note("back to the conversation's tab")
        self.check("back-from-tab-b")

    # ── window ──
    def resize(self, during=False):
        if self.rng.random() < 0.5:
            name, mode, w, h = self.rng.choice(SIZES)
        else:
            name, mode, w, h = "rand", "normal", self.rng.randrange(700, 1800, 10), self.rng.randrange(500, 1000, 10)
        set_window(mode, w, h)
        calibrate()
        self.note(f"window {mode} {w or ''}x{h or ''}" + (" (while drawing)" if during else ""))

    # ── the conversation ──
    PROMPTS = [
        "liste les fichiers de apps/desktop/src/utils et dis en une phrase ce que fait chacun",
        "fais un tableau markdown des cinq plus gros fichiers de docs avec leur nombre de lignes",
        "ecris dans /home/runner/soak/sapin.py un script python d'une trentaine de lignes qui dessine un sapin en ascii, puis execute-le",
        "modifie /home/runner/soak/sapin.py pour qu'il prenne la hauteur en argument, puis lance-le avec 12",
        "explique en detail, avec des titres et des blocs de code, comment terminalPool.ts garde les instances xterm",
        "cherche toutes les occurrences de letterSpacing dans apps/desktop/src et resume ce que tu trouves",
        "fais une todo list de six etapes pour ajouter un theme au terminal, sans rien coder",
        "montre dans un bloc de code les caracteres etoile a huit branches, coin de crochet, cercle plein, traits de boite, et deux emojis fusee et fete, puis explique leur largeur en colonnes",
        "reponds en une ligne : quelle date donne la commande date ?",
        "lance seq 1 300 et donne seulement la somme",
        "resume README.md en cinq puces",
        "compare en un tableau bash, fish, zsh et dash : syntaxe des variables, des boucles, de la completion",
        "ecris un long paragraphe sur l'histoire des terminaux, du teletype a xterm",
        "lis apps/desktop/src/utils/imeGuard.ts et explique son role en trois phrases",
    ]

    def ensure_claude(self):
        if self.claude and box_text_of(self.claude) is not None:
            return True
        if self.claude is None:
            sid = js("window.__probeSid")
            self.claude = sid
            self.panes[sid] = "claude"
        self.pin(self.claude)
        send(f"cd {REPO} && claude\r")
        ok = False
        for _ in range(40):
            if box_text_of(self.claude) is not None:
                ok = True
                break
            time.sleep(1)
        self.note("claude (re)started" if ok else "claude did not start")
        return ok

    def converse(self):
        if not self.ensure_claude():
            return
        sid = self.claude
        self.focus(sid)
        if box_text_of(sid) != "":
            keys("<ctrl+u>", "<ctrl+u>", delay=0.1)
            if box_text_of(sid) != "":
                self.note(f"box not empty ({box_text_of(sid)!r}); turn skipped")
                return
        prompt = self.PROMPTS[self.turn % len(self.PROMPTS)]
        self.turn += 1
        keys(prompt, delay=0.02)
        if box_text_of(sid) != prompt:
            self.note(f"box holds {box_text_of(sid)!r}, not the prompt; nothing sent")
            keys("<ctrl+u>", "<ctrl+u>", delay=0.1)
            return
        keys("<Return>")
        self.note(f"turn {self.turn}: {prompt[:60]}")
        # While it draws: perhaps disturb it, the way a person does.
        time.sleep(self.rng.uniform(1.5, 5))
        r = self.rng.random()
        if r < 0.2:
            self.resize(during=True)
        elif r < 0.35:
            self.focus(sid)
            wheel(self.rng.randint(3, 15))
            self.note("wheel up while drawing")
        elif r < 0.42 and any("esc to interrupt" in x for x in (bottom_rows(sid) or [])):
            keys("<Escape>")
            self.note("interrupted with Escape")
        deadline = time.time() + 240
        while time.time() < deadline:
            rows = bottom_rows(sid) or []
            if not any("esc to interrupt" in x for x in rows) and box_text_of(sid) is not None:
                break
            if not any(x.startswith("❯") for x in rows) and any("Esc to cancel" in x or "Do you want" in x for x in rows):
                keys("<Escape>")  # a question or a permission dialog: declined
                self.note("declined a dialog")
            time.sleep(1.0)
        else:
            self.note("turn still drawing after 240s; interrupted")
            keys("<Escape>")
            time.sleep(2)
        quiet(2.0, 30)
        self.check(f"turn-{self.turn}")
        if self.rng.random() < 0.3:  # read back through the answer, then return
            self.focus(sid)
            wheel(self.rng.randint(5, 30))
            self.check(f"turn-{self.turn}-scrolled-back")
            wheel(-60)
            self.check(f"turn-{self.turn}-scrolled-down")

    def compose(self):
        """Typing in the box without sending: multi-line, accents, erase."""
        if not self.ensure_claude():
            return
        self.focus(self.claude)
        keys("une ligne de brouillon", "<ctrl+j>", "<ctrl+j>", "d", "<eacute>", "j", "<agrave>", " ",
             "<dead_circumflex>", "etre", delay=0.03)
        quiet(6.0, 30)
        self.check("compose-multiline")
        keys(*["<BackSpace>"] * 12, delay=0.02)
        keys("<ctrl+u>", "<ctrl+u>", "<ctrl+u>", delay=0.1)
        keys(*["<BackSpace>"] * 30, delay=0.01)
        quiet(6.0, 30)
        self.check("compose-erased")

    # ── shells ──
    SHELL_CMDS = [
        "ls -la --color=always /usr/bin | head -80",
        "seq 1 2000",
        "printf '%s\\n' 'accents : deja ete ou' && printf '\\033[31mrouge\\033[0m \\033[1mgras\\033[0m \\033[7minverse\\033[0m\\n'",
        "cat /home/runner/rite/README.md",
        "head -c 6000 /home/runner/rite/apps/desktop/dist/index.html",
        "for i in 1 2 3 4 5; do echo ligne $i; sleep 0.2; done",
        "df -h; free -h; uptime",
    ]

    def shell_action(self, sid, shell):
        self.pin(sid)
        self.focus(sid)
        r = self.rng.random()
        glyphs = os.path.join(BENCH, "tui-glyphs.py")
        if r < 0.45:
            cmd = self.rng.choice(self.SHELL_CMDS)
            keys(cmd, "<Return>", delay=0.01)
            what = cmd[:40]
        elif r < 0.6:
            phase = self.rng.choice(["spinner", "tools", "frame", "region", "overwrite"])
            keys(f"python3 {glyphs} {phase}", "<Return>", delay=0.01)
            time.sleep(3)
            what = f"glyphs {phase}"
        elif r < 0.7:
            keys("less /home/runner/rite/README.md", "<Return>", delay=0.01)
            time.sleep(1)
            keys(" ", " ", "b", " ", delay=0.3)
            self.check(f"{shell}-less")
            keys("q")
            what = "less"
        elif r < 0.78:
            keys("man ls", "<Return>", delay=0.01)
            time.sleep(1.5)
            keys(" ", " ", delay=0.3)
            self.check(f"{shell}-man")
            keys("q")
            what = "man"
        elif r < 0.86:
            keys("vi /tmp/soak-vi.txt", "<Return>", delay=0.01)
            time.sleep(1)
            keys("i", "une ligne dans vi ", "d", "<eacute>", "j", "<agrave>", "<Escape>", delay=0.03)
            self.check(f"{shell}-vi")
            keys(":q!", "<Return>", delay=0.05)
            what = "vi"
        elif r < 0.92:
            keys("top -d 0.5", "<Return>", delay=0.01)
            time.sleep(3)
            keys("q")
            what = "top"
        else:
            keys("echo une commande longue " + "x" * self.rng.randint(80, 300), delay=0.005)
            keys(*["<BackSpace>"] * self.rng.randint(5, 60), delay=0.005)
            keys("<ctrl+u>")
            what = "long line typed and erased"
        time.sleep(0.5)
        self.note(f"{shell}: {what}")
        self.check(f"{shell}-{what}")

    def select_text(self):
        sid = self.rng.choice([p for p in self.panes if pane_rect(p)])
        self.pin(sid)
        r = pane_rect(sid)
        y0 = r["y"] + self.rng.uniform(0.2, 0.5) * r["h"]
        y1 = y0 + self.rng.uniform(0.05, 0.3) * r["h"]
        drag_page(r["x"] + 10, y0, r["x"] + r["w"] * self.rng.uniform(0.3, 0.9), y1)
        self.note("selected text with the pointer")
        self.check("selection")
        click_page(r["x"] + r["w"] - 12, r["y"] + 6)

    def run(self):
        self.note(f"soak seed={self.seed} until {time.strftime('%H:%M', time.localtime(self.deadline))} shells={self.shells}")
        open_terminal()
        sid = js("window.__probeSid")
        into_shell("bash")
        self.claude = sid
        self.panes[sid] = "claude"
        calibrate()
        if not self.ensure_claude():
            RESULTS.append(("soak", "NO-TUI", ""))
            return
        actions = [(self.converse, 30), (self.compose, 8), (self.split, 8), (self.close_one, 4),
                   (self.tab_swap, 8), (self.resize, 8), (self.select_text, 6), (self._shell_step, 28)]
        while time.time() < self.deadline:
            fn = self.rng.choices([a for a, _ in actions], [w for _, w in actions])[0]
            try:
                fn()
                if fn == self.resize:
                    self.check("resized")
            except Exception as e:
                self.note(f"step failed: {e}")
                if "focus" in str(e) or "window" in str(e):
                    time.sleep(2)
        claude_quit()

    def _shell_step(self):
        shells = [p for p, k in self.panes.items() if k not in ("claude",) and pane_rect(p)]
        if not shells:
            return self.split()
        sid = self.rng.choice(shells)
        self.shell_action(sid, self.panes[sid])


def box_text_of(sid):
    """Claude's input box in pane `sid`, without what Claude greys in itself: the
    placeholder, and the next prompt it suggests — dim cells, which nobody typed."""
    t = js(
        f"(() => {{ const i = {ACTIVE}.get({json.dumps(sid)}); if (!i) return null; const t = i.term;"
        " const buf = t.buffer.active; let found = null;"
        " for (let y = 0; y < t.rows; y++) { const l = buf.getLine(buf.baseY + y); if (!l) continue;"
        "   if (!l.translateToString(true).startsWith('\\u276f')) continue;"
        "   let s = ''; for (let x = 1; x < l.length; x++) { const c = l.getCell(x); if (!c) break;"
        "     if (!c.isDim()) s += c.getChars() || ' '; } found = s; }"
        " return found; })()"
    )
    if t is None:
        return None
    t = t.replace("\xa0", " ").strip()
    return "" if t.startswith('Try "') else t


def scenario_soak():
    minutes = float(os.environ.get("RITE_SOAK_MINUTES", "60"))
    seed = int(os.environ.get("RITE_SOAK_SEED") or random.randrange(1 << 30))
    Soak(minutes, seed).run()


def wheel_cycles(tag, sid, reps=3):
    """Wheel up k notches, judge; wheel back to the bottom, judge — the gesture after which
    the soak saw the whole pane painted one row low (the last notch never painted)."""
    r = pane_rect(sid)
    move_page(r["x"] + r["w"] / 2, r["y"] + r["h"] / 2)
    reps = int(os.environ.get("RITE_WHEEL_REPS", reps))
    for rep in range(reps):
        for k, back in ((1, 6), (3, 8), (10, 15), (20, 60)):  # the last: the soak's overshoot
            wheel(k)
            checkpoint(f"{tag}-r{rep}-up{k}")
            wheel(-back)
            checkpoint(f"{tag}-r{rep}-down{k}")


def scenario_wheel():
    """The real wheel over a shell's scrollback, at every size."""
    open_terminal()
    sid = js("window.__probeSid")
    send("seq 1 3000\r")
    quiet(1.0)
    for name, mode, w, h in SIZES:
        set_window(mode, w, h)
        calibrate()
        wheel_cycles(f"wheel-{name}", sid)


def scenario_wheel_claude():
    """The same over Claude's conversation: one real prompt for a long answer, then the
    wheel through it at every size."""
    if not claude_box("bash"):
        RESULTS.append(("wheel-claude", "NO-TUI", ""))
        return
    sid = js("window.__probeSid")
    calibrate()
    # Every byte Claude writes from here, kept: a replay of it in a plain shell would make
    # this finding reproducible without a prompt.
    js(f"(() => {{ const t = {ACTIVE}.get({json.dumps(sid)}).term; const w = t.write.bind(t); window.__rec = [];"
       " t.write = (d, cb) => { window.__rec.push(typeof d === 'string' ? d : new TextDecoder().decode(d)); return w(d, cb); };"
       " return 1; })()")
    prompt = "ecris un long paragraphe sur l'histoire des terminaux, du teletype a xterm"
    assert_box_empty("wheel-claude")
    keys(prompt, delay=0.02)
    if box_text_of(sid) != prompt:
        raise RuntimeError(f"wheel-claude: box holds {box_text_of(sid)!r}; nothing sent")
    keys("<Return>")
    time.sleep(5)
    deadline = time.time() + 180
    while time.time() < deadline and (any("esc to interrupt" in x for x in (bottom_rows(sid) or []))
                                      or box_text_of(sid) is None):
        time.sleep(1)
    quiet(2.0, 30)
    for name, mode, w, h in SIZES:
        set_window(mode, w, h)
        calibrate()
        quiet(1.5, 30)
        wheel_cycles(f"wheel-claude-{name}", sid)
    with open(os.path.join(OUT, "claude-stream.txt"), "w") as f:
        f.write(js("window.__rec.join('')", timeout=30) or "")
    claude_quit()


def scenario_wheel_replay():
    """The wheel over a replay of what Claude wrote (RITE_REPLAY, recorded by wheel-claude
    in claude-stream.txt), catted into a plain shell — the same screen with no prompt sent.
    If this reproduces the stale paint, the finding no longer needs an account."""
    src = os.environ.get("RITE_REPLAY") or os.path.join(REPO, "replay.txt")
    if not os.path.exists(src):
        RESULTS.append(("wheel-replay", "ERROR no replay file", ""))
        return
    open_terminal()
    sid = js("window.__probeSid")
    send(f"clear; cat {src}; printf '\\033[?2026l\\033[?25h'\r")
    quiet(2.0, 30)
    for name, mode, w, h in SIZES:
        set_window(mode, w, h)
        calibrate()
        quiet(1.5, 30)
        wheel_cycles(f"wheel-replay-{name}", sid)


SCENARIOS = {
    "smoke": scenario_smoke,
    "glyphs": scenario_glyphs,
    "keys-bash": lambda: scenario_realkeys("bash"),
    "keys-fish": lambda: scenario_realkeys("fish"),
    "peek": scenario_peek,
    "window": scenario_window,
    "selftest": scenario_selftest,
    "bash": lambda: scenario_shell("bash"),
    "fish": lambda: scenario_shell("fish"),
    "claude-bash": lambda: scenario_claude("bash"),
    "claude-fish": lambda: scenario_claude("fish"),
    "ckeys-bash": lambda: scenario_claude_keys("bash"),
    "ckeys-fish": lambda: scenario_claude_keys("fish"),
    "answer-bash": lambda: scenario_claude_answer("bash"),
    "answer-fish": lambda: scenario_claude_answer("fish"),
    "paste": scenario_paste,
    "soak": scenario_soak,
    "wheel": scenario_wheel,
    "wheel-claude": scenario_wheel_claude,
    "wheel-replay": scenario_wheel_replay,
}


def main():
    args = sys.argv[1:]
    if args == ["--list"]:
        print("\n".join(SCENARIOS))
        return 0
    wanted = args or ["selftest"] + [n for n in SCENARIOS if n not in ("smoke", "selftest", "peek", "window")
                                and n not in ("answer-bash", "answer-fish", "soak", "wheel-claude")  # prompts: by name only
                                and (BACKEND == "kde" or not n.startswith(("claude-", "ckeys-", "paste")))]
    os.makedirs(OUT, exist_ok=True)
    print(f"backend {BACKEND}")
    if BACKEND == "x11" and not os.environ.get("DISPLAY"):
        subprocess.Popen(["Xvfb", ":99", "-screen", "0", f"{XVFB_SIZE[0]}x{XVFB_SIZE[1]}x24"],
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        os.environ["DISPLAY"] = ":99"
        time.sleep(2)
    threading.Thread(target=lambda: ThreadingHTTPServer(("127.0.0.1", PORT), Broker).serve_forever(),
                     daemon=True).start()
    # A killed probe still closes its window and its virtual keyboard.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    launch()
    try:
        set_window("normal", 1200, 800)
        for name in wanted:
            print(f"\n{name}", flush=True)
            try:
                SCENARIOS[name]()
            except Exception as e:  # one broken scenario must not hide the others' results
                RESULTS.append((name, f"ERROR {e}", ""))
                print(f"  ERROR {e}", flush=True)
    finally:
        stop()

    print("\nsummary")
    counts = {}
    for label, verdict, _ in RESULTS:
        key = verdict.split("(")[0]
        counts[key] = counts.get(key, 0) + 1
    print("  " + "  ".join(f"{k}={v}" for k, v in sorted(counts.items())))
    print(f"  evidence: {OUT}")
    bad = [r for r in RESULTS if r[1].startswith(("LAYER", "OVERLAY", "ERROR", "NO-"))]
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
