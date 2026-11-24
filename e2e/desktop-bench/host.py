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

Keystrokes go in through `term.input(data, true)`, which is xterm's own entry for typed
data — it reaches `onData`, and so the PTY, exactly as a keypress does. The input path
is not under suspicion (the bytes are clean, and 12 tests cover the IME guard); the
output it provokes is.

WINDOW CONTROL is KWin's own scripting over DBus: resize, maximise, fullscreen, activate.
Screenshots are spectacle's background mode on the active window, without decorations.
KDE only, on purpose — it is the desktop the fault was reported on.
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
    """The terminal whose container is visible and largest — the focused pane."""
    return (
        "(() => { const p = window.__RITE_DIAG__.pool; let best = null, area = -1;"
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
    """REAL keystrokes (X11 backend only): each item is literal text for `xdotool type`, or
    `<keysym>` for one key — `<dead_circumflex>`, `<shift+Return>`, `<BackSpace>`.
    They travel the path a person's do: X, GTK's input method, WebKit, the hidden textarea,
    the IME guard, xterm."""
    if BACKEND != "x11":
        raise RuntimeError("real keys need the X11 backend")
    activate()
    for it in items:
        if it.startswith("<") and it.endswith(">"):
            xdo("key", "--delay", str(int(delay * 1000)), it[1:-1])
        else:
            xdo("type", "--delay", str(int(delay * 1000)), it)
        time.sleep(delay)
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
        if os.path.exists(path):
            os.unlink(path)
        time.sleep(0.5)
    raise RuntimeError("could not shoot the probe's own window (focus taken elsewhere?)")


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
        subprocess.run([MAGICK, src, "-crop", geo, "+repage", "-fill", "black",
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
        if colour in ("gray(255)", "srgb(255,255,255)", "white") and area >= SPECK:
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
    a = screenshot(os.path.join(OUT, f"{label}.a.png"), g)
    rows_mid = buffer_rows()
    repaint()
    b = screenshot(os.path.join(OUT, f"{label}.b.png"), g)
    rows_after = buffer_rows()
    ov = overlay_state()
    hide_overlays(True)
    c = screenshot(os.path.join(OUT, f"{label}.c.png"), g)
    hide_overlays(False)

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
    if moved:
        verdict = "UNSTABLE"  # the terminal changed under the screenshots; nothing to judge
    else:
        verdict = "+".join(found) or "clean"
    cap += "\n--- overlays ---\n" + json.dumps(ov) + "\n"
    with open(os.path.join(OUT, f"{label}.capture.txt"), "w") as f:
        f.write(cap)
    if verdict in ("clean", "UNSTABLE"):
        # Keep the evidence only where there is something to look at.
        for suffix in (".a.png", ".b.png", ".c.png", ".diff.png", ".overlay.png"):
            p = os.path.join(OUT, label + suffix)
            if verdict == "clean" and os.path.exists(p):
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


def stop():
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
    before = js(f"{ACTIVE}.getAllSessionIds().length")
    if not click_text("Terminal"):
        raise RuntimeError("no Terminal button")
    for _ in range(60):
        if js(f"{ACTIVE}.getAllSessionIds().length") > before and js(f"!!({term_expr()})"):
            break
        time.sleep(0.25)
    else:
        raise RuntimeError("the terminal never appeared")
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
}


def main():
    args = sys.argv[1:]
    if args == ["--list"]:
        print("\n".join(SCENARIOS))
        return 0
    wanted = args or ["selftest"] + [n for n in SCENARIOS if n not in ("smoke", "selftest", "peek", "window")
                                and (BACKEND == "x11" or not n.startswith("keys-"))
                                and (BACKEND == "kde" or not n.startswith("claude-"))]
    os.makedirs(OUT, exist_ok=True)
    print(f"backend {BACKEND}")
    if BACKEND == "x11" and not os.environ.get("DISPLAY"):
        subprocess.Popen(["Xvfb", ":99", "-screen", "0", f"{XVFB_SIZE[0]}x{XVFB_SIZE[1]}x24"],
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        os.environ["DISPLAY"] = ":99"
        time.sleep(2)
    threading.Thread(target=lambda: ThreadingHTTPServer(("127.0.0.1", PORT), Broker).serve_forever(),
                     daemon=True).start()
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
    bad = [r for r in RESULTS if r[1].startswith(("LAYER", "OVERLAY", "ERROR", "NO-TUI"))]
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
