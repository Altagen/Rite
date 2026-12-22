#!/usr/bin/env python3
"""
Desktop bench: drives the real Rite window in a throwaway X server.

It runs INSIDE the harness container, where the binary, Xvfb and xdotool live. Three
channels observe what happens, and none of them is a screenshot read by eye:

  - the bytes that reach the PTY        (RITE_TRACE_INPUT=1 in the client's own log)
  - the browser events the engine emits (the page agent beacons them)
  - the size the shell actually has     (the winsize of its own tty, read from /proc)

A screenshot is taken as well, because some failures are only visible.
"""
import json, os, queue, re, signal, subprocess, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = 9931
OUT = "/out"
RITE = "/workspace/target/release/rite"
LOG = "/tmp/rite.log"
DISPLAY = ":99"

# ── the broker: one command out, one result back, plus the event sink ────────────
_cmds: "queue.Queue[dict]" = queue.Queue()
_results: "dict[str, dict]" = {}
_events: list[str] = []
_hello = threading.Event()


class Broker(BaseHTTPRequestHandler):
    def _send(self, code, body=b"", ctype="application/json"):
        self.send_response(code)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Content-Type", ctype)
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
        elif self.path == "/ime":
            _events.extend(body.splitlines())
        elif self.path == "/hello":
            _hello.set()
        self._send(204)

    def log_message(self, *a):
        pass

    def handle_one_request(self):
        # The command channel is a long poll: the page gives up on it routinely, and a
        # closed socket is the normal end of a request here, not an error worth a trace.
        try:
            super().handle_one_request()
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True


def serve():
    ThreadingHTTPServer(("127.0.0.1", PORT), Broker).serve_forever()


# ── talking to the page ──────────────────────────────────────────────────────────
_seq = 0


def js(expr, timeout=10):
    """Evaluate one expression in the page and return its value."""
    global _seq
    _seq += 1
    ident = f"c{_seq}"
    _cmds.put({"id": ident, "js": expr})
    deadline = time.time() + timeout
    while time.time() < deadline:
        if ident in _results:
            msg = _results.pop(ident)
            if not msg["ok"]:
                raise RuntimeError(f"page error: {msg['value']}")
            return msg["value"]
        time.sleep(0.05)
    raise TimeoutError(f"no answer for {expr[:60]}")


# ── the X server and the window ──────────────────────────────────────────────────
def x(*args, **kw):
    return subprocess.run(args, capture_output=True, text=True, **kw).stdout.strip()


def window_id():
    """The Rite window, which is the visible one named Rite — not the 1x1 helpers."""
    for _ in range(60):
        for wid in x("xdotool", "search", "--onlyvisible", "--name", "^Rite$").split():
            geo = x("xdotool", "getwindowgeometry", wid)
            m = re.search(r"Geometry: (\d+)x(\d+)", geo)
            if m and int(m.group(1)) > 200:
                return wid
        time.sleep(0.5)
    raise RuntimeError("no Rite window")


def resize(wid, w, h):
    subprocess.run(["xdotool", "windowsize", wid, str(w), str(h)], check=True)
    time.sleep(1.2)


def focus(wid):
    # `windowactivate` needs a window manager to claim _NET_ACTIVE_WINDOW, and this X
    # server has none. `windowfocus` sets the input focus directly, which is all a
    # keystroke needs.
    subprocess.run(["xdotool", "windowraise", wid], check=False)
    subprocess.run(["xdotool", "windowfocus", "--sync", wid], check=False)
    time.sleep(0.3)


def type_text(text, delay=40):
    subprocess.run(["xdotool", "type", "--delay", str(delay), text], check=True)
    time.sleep(0.4)


def press(*keys):
    for k in keys:
        subprocess.run(["xdotool", "key", k], check=True)
        time.sleep(0.15)
    time.sleep(0.4)


def shot(name):
    path = f"{OUT}/{name}.png"
    subprocess.run(["import", "-window", "root", path], check=False)
    return path


# ── the shell's own view of its terminal ─────────────────────────────────────────
def pty_size():
    """rows, cols as the shell's tty reports them — the PTY's truth, not the UI's."""
    for pid in os.listdir("/proc"):
        if not pid.isdigit():
            continue
        try:
            with open(f"/proc/{pid}/comm") as f:
                if f.read().strip() not in ("fish", "bash", "sh", "zsh"):
                    continue
            with open(f"/proc/{pid}/stat") as f:
                ppid = f.read().split()[3]
            with open(f"/proc/{ppid}/comm") as f:
                if f.read().strip() != "rite":
                    continue
            out = subprocess.run(
                ["stty", "size"], stdin=open(f"/proc/{pid}/fd/0"),
                capture_output=True, text=True,
            ).stdout.split()
            return int(out[0]), int(out[1])
        except Exception:
            continue
    return None


# ── what reached the PTY ─────────────────────────────────────────────────────────
TRACE = re.compile(r"\[trace-input\].*hex=\[([0-9a-f ]*)\]")


def sent_bytes(since=0):
    """Every byte posted to a terminal since `since`, as a flat list."""
    out = []
    with open(LOG, errors="replace") as f:
        for line in f:
            m = TRACE.search(line)
            if m:
                out.append(m.group(1))
    return out[since:]


# ── the report ───────────────────────────────────────────────────────────────────
FAILED = []


def check(name, ok, detail=""):
    print(("  ok   " if ok else "  FAIL ") + name + (f"   {detail}" if detail else ""))
    if not ok:
        FAILED.append(name)
    return ok


# ── scenarios ────────────────────────────────────────────────────────────────────
def scenario_probe(wid):
    """What the page offers, so a scenario can act on names instead of coordinates."""
    print("\nprobe")
    print("  url      ", js("location.href"))
    print("  title    ", js("document.title"))
    ids = js("Array.from(document.querySelectorAll('[data-testid]')).map(e=>e.dataset.testid)")
    print("  testids  ", ids)
    btns = js(
        "Array.from(document.querySelectorAll('button')).map(b=>b.textContent.trim())"
        ".filter(Boolean).slice(0,30)"
    )
    print("  buttons  ", btns)
    print("  shot     ", shot("probe"))
    # The shell picker's own menu, which a scenario about a given shell has to reach.
    if js("(() => { const b = Array.from(document.querySelectorAll('button'))"
          ".find(b => /\\uD83D\\uDC1A/.test(b.textContent));"
          " if (!b) return false; b.click(); return true; })()"):
        time.sleep(0.6)
        print("  shells   ", js(
            "Array.from(document.querySelectorAll('button,[role=menuitem]'))"
            ".map(b=>b.textContent.trim()).filter(Boolean).slice(0,40)"
        ))


def click_text(label):
    """Click the button whose label is exactly `label`. Names survive a redesign; the
    coordinates of a button do not, and a bench that clicks pixels fails on a theme."""
    return js(
        "(() => { const b = Array.from(document.querySelectorAll('button'))"
        f".find(b => b.textContent.trim() === {label!r});"
        " if (!b) return false; b.click(); return true; })()"
    )


def pick_shell(name):
    """Open the toolbar's shell picker and choose the shell whose entry names `name`.

    The pane the "Terminal" button opens runs the frontend's default shell, so a scenario
    about a particular shell has to ask for it the way a user does.
    """
    opened = js(
        "(() => { const b = Array.from(document.querySelectorAll('button'))"
        '.find(b => /\\uD83D\\uDC1A/.test(b.textContent));'
        " if (!b) return false; b.click(); return true; })()"
    )
    if not opened:
        return False
    time.sleep(0.6)
    return js(
        "(() => { const b = Array.from(document.querySelectorAll('button,[role=menuitem],li'))"
        f".find(b => b.textContent.toLowerCase().includes({name!r}));"
        " if (!b) return false; b.click(); return true; })()"
    )


def open_terminal():
    """Open a local shell pane and wait for xterm to paint."""
    if not click_text("Terminal"):
        return False
    for _ in range(40):
        if js("!!document.querySelector('.xterm-rows')"):
            time.sleep(1.5)
            return True
        time.sleep(0.5)
    return False


def xterm_geometry():
    """The grid xterm is painting.

    Rows are the row elements. Columns cannot be counted from the text — a row holds only
    the characters actually painted, so an empty line measures zero — so they are derived
    from the geometry: the screen's width over the width of one cell, which xterm measures
    into `.xterm-char-measure-element` as a run of 32 glyphs.
    """
    return js(
        "(() => {"
        " const rows = document.querySelector('.xterm-rows');"
        " const screen = document.querySelector('.xterm-screen');"
        " const measure = document.querySelector('.xterm-char-measure-element');"
        " if (!rows || !screen || !measure) return null;"
        " const cell = measure.getBoundingClientRect().width / (measure.textContent.length || 1);"
        " return { rows: rows.children.length,"
        "   cols: cell > 0 ? Math.floor(screen.getBoundingClientRect().width / cell) : null,"
        "   cell: Math.round(cell * 100) / 100,"
        "   screenWidth: Math.round(screen.getBoundingClientRect().width) }; })()"
    )


def screen_text():
    """What the terminal is painting, line by line."""
    return js(
        "Array.from(document.querySelectorAll('.xterm-rows > div'))"
        ".map(d => d.textContent.replace(/\\u00a0/g,' ').trimEnd())"
    )


def scenario_size(wid):
    """The PTY must learn the pane's real size, at open and after a window resize."""
    print("\nterminal size")
    check("a local terminal opens", open_terminal())
    geo = xterm_geometry()
    pty = pty_size()
    check("the PTY is not left at its placeholder 24x80", pty != (24, 80), f"pty={pty}")
    check(
        "the PTY width matches what xterm paints",
        pty is not None and geo is not None and abs(pty[1] - geo["cols"]) <= 1,
        f"pty={pty} xterm={geo}",
    )
    shot("size-before-resize")

    resize(wid, 700, 600)
    time.sleep(1.5)
    geo2 = xterm_geometry()
    pty2 = pty_size()
    check("a window resize reaches the PTY", pty2 != pty, f"{pty} -> {pty2}")
    check(
        "and the PTY still matches the pane",
        pty2 is not None and geo2 is not None and abs(pty2[1] - geo2["cols"]) <= 1,
        f"pty={pty2} xterm={geo2}",
    )
    shot("size-after-resize")
    resize(wid, 1200, 800)


def scenario_accents(wid):
    """A dead-key accent sends one character, and nothing else."""
    print("\naccented input")
    if not js("!!document.querySelector('.xterm-rows')"):
        check("a local terminal opens", open_terminal())
    focus(wid)
    js("document.querySelector('.xterm-helper-textarea')?.focus()")
    time.sleep(0.3)

    before = len(sent_bytes())
    press("dead_circumflex", "o")
    after = sent_bytes(before)
    check("^ then o sends exactly one chunk", len(after) == 1, f"sent={after}")
    check("and that chunk is ô (c3 b4)", after == ["c3 b4"], f"sent={after}")

    before = len(sent_bytes())
    press("eacute")
    after = sent_bytes(before)
    check("a directly typed é sends it once", after == ["c3 a9"], f"sent={after}")

    before = len(sent_bytes())
    type_text("hello")
    after = sent_bytes(before)
    check("plain letters are unaffected", len(after) == 5, f"sent={after}")
    check("no DEL was invented", "7f" not in after, f"sent={after}")

    # xterm's hidden textarea keeps what it could not attribute to a keystroke, and this
    # engine never empties it on an ordinary key. It is bounded all the same: xterm clears
    # it on Enter, on Ctrl+C and on blur. Measured here rather than assumed, because the
    # replay bug was that buffer being sent whole.
    hoard = js("document.querySelector('.xterm-helper-textarea').value")
    press("Return")
    time.sleep(0.4)
    after_enter = js("document.querySelector('.xterm-helper-textarea').value")
    check("Enter empties the hidden textarea", after_enter == "", f"before={hoard!r} after={after_enter!r}")

    type_text("more")
    time.sleep(0.3)
    js("document.querySelector('.xterm-helper-textarea').blur()")
    time.sleep(0.4)
    check(
        "blur empties it too",
        js("document.querySelector('.xterm-helper-textarea').value") == "",
    )
    shot("accents")


def scenario_clean(wid):
    """A whole accented command, and a screen that holds nothing but it."""
    print("\nscreen integrity")
    if not js("!!document.querySelector('.xterm-rows')"):
        check("a local terminal opens", open_terminal())
    focus(wid)
    js("document.querySelector('.xterm-helper-textarea')?.focus()")
    time.sleep(0.3)

    # Start from a clean screen so the count below is about this command alone. Ctrl+C
    # first: a scenario before this one may have left a line typed and unsent, which would
    # otherwise glue itself to `clear` and leave the screen full.
    press("ctrl+c")
    type_text("clear")
    press("Return")
    time.sleep(0.6)

    before = len(sent_bytes())
    type_text("echo d")
    press("eacute")
    type_text("j")
    press("agrave")
    type_text(" ")
    press("dead_circumflex", "o")
    type_text("ter")
    typed = sent_bytes(before)

    lines = [l for l in screen_text() if l]
    check(
        "the command line shows what was typed",
        any("echo déjà ôter" in l for l in lines),
        f"lines={lines}",
    )
    check("no pending accent is left on screen", not any("^" in l for l in lines), f"lines={lines}")

    press("Return")
    time.sleep(0.8)
    lines = [l for l in screen_text() if l]
    body = "\n".join(lines)
    check(
        "the output is the command's, once",
        body.count("déjà ôter") == 2,
        f"count={body.count('déjà ôter')} lines={lines}",
    )
    check("the command line is not duplicated", body.count("echo") == 1, f"lines={lines}")
    check("nothing was deleted", "7f" not in typed, f"sent={typed}")
    shot("clean")


def scenario_tab(wid):
    """Tab reaches the shell, and the shell completes with it."""
    print("\nshell completion")
    wanted = os.environ.get("RITE_BENCH_PICK_SHELL", "")
    if wanted:
        # The menu entry chooses the shell; the pane still opens from the Terminal button.
        check(f"{wanted} is chosen in the shell picker", pick_shell(wanted))
        check(f"a {wanted} pane opens", open_terminal())
    elif not js("!!document.querySelector('.xterm-rows')"):
        check("a local terminal opens", open_terminal())
    focus(wid)
    js("document.querySelector('.xterm-helper-textarea')?.focus()")
    time.sleep(0.3)

    press("ctrl+c")
    time.sleep(0.4)
    before = len(sent_bytes())
    type_text("ech")
    press("Tab")
    time.sleep(0.8)
    after = sent_bytes(before)
    check("Tab is sent to the shell as 09", "09" in after, f"sent={after}")
    # Which shell actually answered, named in the client's own log: the scenario is about
    # completion, and completion is the shell's, so a run has to say whose it tested.
    shell = ""
    with open(LOG, errors="replace") as f:
        for line in f:
            if "Using shell:" in line:
                shell = line.split("Using shell:")[1].strip()
    check("the pane runs a shell the log names", bool(shell), f"shell={shell or 'unknown'}")

    lines = [l for l in screen_text() if l]
    check(
        "the shell completed the word",
        any(l.rstrip().endswith("echo") for l in lines),
        f"lines={lines[-3:]}",
    )
    # The other completion, and the one a user meets first: several candidates, which fish
    # and bash draw as a LIST under the prompt. A single candidate completes in place and
    # needs no pager at all, so it says nothing about this.
    press("ctrl+c")
    type_text("mkdir -p zz_one zz_two zz_three")
    press("Return")
    time.sleep(0.8)
    before = len(sent_bytes())
    type_text("cd zz_")
    press("Tab")
    time.sleep(1.2)
    after = sent_bytes(before)
    check("Tab after a prefix with several matches is sent", "09" in after, f"sent={after}")

    lines = [l for l in screen_text() if l]
    shown = sum(1 for l in lines if "zz_one" in l or "zz_two" in l or "zz_three" in l)
    check(
        "the candidates are listed on screen",
        shown >= 1 and any("zz_one" in l and "zz_two" in l for l in lines)
        or sum(1 for l in lines if "zz_" in l) >= 2,
        f"lines={lines[-6:]}",
    )
    press("ctrl+c")
    shot("tab")


def scenario_picker(wid):
    """The key path can be filled by the shell, not only typed.

    The native chooser itself is not scriptable — it is a GTK dialog owned by the toolkit —
    so this drives the hook the shell was given for exactly that: a `pick-file` message
    carrying the path answers without raising a dialog. What it proves is the whole round
    trip through the real binary: the IPC is decoded, the answer reaches THIS window, and
    the page fills its field. The chooser's own branch is covered by the shell's unit tests.
    """
    print("\nkey path from the shell")
    focus(wid)
    asked = "/home/someone/.ssh/id_from_the_shell"
    ok = js(
        "(() => { if (!window.ipc) return 'no ipc';"
        " window.__PICKED__ = null;"
        " window.addEventListener('rite-file-picked', e => { window.__PICKED__ = e.detail; });"
        f" window.ipc.postMessage(JSON.stringify({{type:'pick-file',token:'bench-1',path:{asked!r}}}));"
        " return 'sent'; })()"
    )
    check("the page can ask the shell for a chooser", ok == "sent", f"js={ok}")
    time.sleep(1.0)
    got = js("window.__PICKED__")
    check(
        "the shell answers the window that asked, with the path",
        isinstance(got, dict) and got.get("token") == "bench-1" and got.get("path") == asked,
        f"detail={got}",
    )

    # And a cancelled chooser has to answer too, or the page waits on its promise for good.
    # This one raises the real GTK dialog, so it has to be dismissed where it lives: the
    # keystroke goes to the dialog's own window, which has to take the input focus first —
    # there is no window manager here to hand it over.
    js(
        "(() => { window.__PICKED__ = null;"
        " window.ipc.postMessage(JSON.stringify({type:'pick-file',token:'bench-2'}));"
        " return true; })()"
    )
    chooser = ""
    for _ in range(20):
        found = x("xdotool", "search", "--onlyvisible", "--name", "Choose a file").split()
        if found:
            chooser = found[-1]
            break
        time.sleep(0.3)
    check("the native chooser opens when no path is given", bool(chooser), f"window={chooser!r}")
    if chooser:
        focus(chooser)
        press("Escape")
    time.sleep(1.2)
    got = js("window.__PICKED__")
    check(
        "a cancelled chooser answers with no path",
        isinstance(got, dict) and got.get("token") == "bench-2" and not got.get("path"),
        f"detail={got}",
    )
    shot("picker")


def scenario_second(wid):
    """A second Rite, on its own data directory, gets a window instead of dying.

    Two processes cannot share one GApplication id: the second cannot own the bus name and
    GTK crashes inside `gtk_window_set_application` — no message, no stderr, four coredumps
    to find out. The id is therefore derived from the data directory, so only an installed
    Rite claims the canonical one. This proves both halves: derived ids live side by side,
    and forcing them to share still kills the newcomer, which is why the derivation exists.
    """
    print("\na second instance")
    before = set(x("xdotool", "search", "--onlyvisible", "--name", "^Rite$").split())

    def start(home, env_extra=None):
        env = dict(os.environ)
        env.update(HOME=home, XDG_DATA_HOME=f"{home}/.local/share",
                   XDG_CONFIG_HOME=f"{home}/.config")
        env.pop("RITE_APP_ID", None)
        env.update(env_extra or {})
        os.makedirs(f"{home}/.local/share", exist_ok=True)
        return subprocess.Popen([RITE], env=env,
                                stdout=open(f"/tmp/rite-second.log", "w"),
                                stderr=subprocess.STDOUT)

    second = start("/tmp/rite-home-2")
    found = set()
    for _ in range(40):
        found = set(x("xdotool", "search", "--onlyvisible", "--name", "^Rite$").split()) - before
        if found and second.poll() is None:
            break
        time.sleep(0.5)
    check(
        "a second data directory gets its own window",
        bool(found) and second.poll() is None,
        f"new windows={sorted(found)} exit={second.poll()}",
    )
    shot("second")
    second.terminate()
    try:
        second.wait(timeout=10)
    except subprocess.TimeoutExpired:
        second.kill()

    # The defect itself, on purpose: the same id in two processes.
    time.sleep(1.0)
    before = set(x("xdotool", "search", "--onlyvisible", "--name", "^Rite$").split())
    forced = start("/tmp/rite-home-3", {"RITE_APP_ID": "io.github.altagen.rite.bench"})
    died = False
    for _ in range(30):
        if forced.poll() is not None:
            died = True
            break
        time.sleep(0.5)
    check(
        "sharing an id is what kills it, which the derived id avoids",
        died,
        f"exit={forced.poll()} windows={sorted(set(x('xdotool','search','--onlyvisible','--name','^Rite$').split()) - before)}",
    )
    if not died:
        forced.terminate()
    # And the instance this bench drives is still the one it was driving.
    check("the first instance is untouched", js("1+1") == 2)


def drag_over(wid, needle, mid_drag=False):
    """Drag the real mouse across the row carrying `needle`, and say if it selected.

    `mid_drag` returns the rect count from BEFORE the button is released as well, as
    `(mid, after)`. A mode that copies on selection releases it on that very mouseup, so
    counting only afterwards cannot tell a drag that selected nothing from one that
    selected and was released — two different bugs with the same reading.

    A real pointer, not a synthetic MouseEvent: dispatching mousedown/mousemove/mouseup
    with clientX/clientY reaches xterm's selection service in Chromium and reaches nothing
    in WebKitGTK — measured, 0 selection rects — which is exactly the kind of gap this
    bench exists for. The window carries no decorations under this X server, so a client
    coordinate is a screen coordinate plus the window's own origin.
    """
    rect = js(
        "(() => { const rows = document.querySelectorAll('.xterm-rows > div');"
        f" const row = Array.from(rows).find(r => /{needle}/.test(r.textContent||''));"
        " if (!row) return null; const b = row.getBoundingClientRect();"
        " return {left: Math.round(b.left), right: Math.round(b.right),"
        "         mid: Math.round(b.top + b.height/2)}; })()"
    )
    if not rect:
        return None
    geo = x("xdotool", "getwindowgeometry", "--shell", wid)
    org = dict(l.split("=", 1) for l in geo.splitlines() if "=" in l)
    ox, oy = int(org["X"]), int(org["Y"])
    y = oy + rect["mid"]
    subprocess.run(["xdotool", "mousemove", str(ox + rect["left"] + 2), str(y)], check=False)
    subprocess.run(["xdotool", "mousedown", "1"], check=False)
    time.sleep(0.2)
    subprocess.run(
        ["xdotool", "mousemove", str(ox + (rect["left"] + rect["right"]) // 2), str(y)],
        check=False,
    )
    time.sleep(0.2)
    subprocess.run(["xdotool", "mousemove", str(ox + rect["right"] - 4), str(y)], check=False)
    time.sleep(0.2)
    mid = js("document.querySelectorAll('.xterm-selection div').length") if mid_drag else None
    subprocess.run(["xdotool", "mouseup", "1"], check=False)
    time.sleep(0.5)
    after = js("document.querySelectorAll('.xterm-selection div').length")
    return (mid, after) if mid_drag else after


def clipboard_through_a_gesture(write=None):
    """Read, or write then read, the clipboard from inside a real keydown.

    The Clipboard API is gated on transient activation on this engine: the same call is
    `NotAllowedError` from an eval and fine from a keydown. So the bench installs a
    handler, presses a key, and reads the answer back — which is also exactly how the
    client's own guard has to do it.
    """
    js(
        "window.__CB = 'not fired';"
        " window.__probe = (e) => { if (e.key !== 'F8') return;"
        "   const w = " + ("navigator.clipboard.writeText(%r)" % write if write is not None
                           else "Promise.resolve()") + ";"
        "   w.then(() => navigator.clipboard.readText())"
        "    .then(v => window.__CB = 'ok:' + v)"
        "    .catch(err => window.__CB = 'ERR ' + err.name); };"
        " window.addEventListener('keydown', window.__probe, true); 1"
    )
    press("F8")
    time.sleep(1.2)
    out = js("window.__CB")
    js("window.removeEventListener('keydown', window.__probe, true); 1")
    return out


def scenario_clipboard(wid):
    """Copy and paste, on the engine Rite actually ships in.

    Both halves were measured here before they were written. What the measurements said,
    and what this scenario now holds:

      - `Ctrl+Shift+C` sent nothing and copied nothing: no chord fired xterm's own copy.
      - `Ctrl+Shift+V` already pastes, so paste is deliberately not bound — it must still
        happen exactly once.
      - a middle click with an empty clipboard sent `ESC[200~ ESC[201~`, two escape
        sequences around no text. The browser suite cannot assert that one: a synthetic
        empty paste delivers nothing either way, and a page cannot clear what X11 holds.
    """
    print("\nclipboard")
    if not js("!!document.querySelector('.xterm-rows')"):
        check("a local terminal opens", open_terminal())
    focus(wid)
    js("document.querySelector('.xterm-helper-textarea')?.focus()")
    time.sleep(0.3)

    # The API is there, and it answers from a gesture. Both are preconditions of the
    # design, so a change in the engine shows up here rather than as a silent no-copy.
    check("the engine is a secure context", js("window.isSecureContext") is True)
    check("the clipboard API exists", js("!!(navigator.clipboard && navigator.clipboard.readText)"))
    probe = clipboard_through_a_gesture("BENCH-GESTURE")
    check(
        "the clipboard answers from inside a keydown",
        probe == "ok:BENCH-GESTURE",
        f"got {probe}",
    )

    press("ctrl+c")
    time.sleep(0.3)
    type_text("echo BENCH-SELECT")
    time.sleep(0.6)

    rects = drag_over(wid, "BENCH-SELECT")
    check("dragging the mouse selects something", bool(rects), f"{rects} selection rects")

    before = len(sent_bytes())
    press("ctrl+shift+c")
    time.sleep(0.6)
    after = sent_bytes(before)
    # A terminal that copies AND sends is worse than one that only sends: the shell acts
    # on something nobody typed.
    check("the copy chord sends nothing to the shell", after == [], f"sent={after}")
    got = clipboard_through_a_gesture()
    check(
        "the copy chord put the selection on the clipboard",
        isinstance(got, str) and "BENCH-SELECT" in got,
        f"got {got}",
    )

    # Nothing to paste, established rather than hoped for: the clipboard is emptied from
    # inside a gesture, which is the only way to touch it here.
    clipboard_through_a_gesture("")
    before = len(sent_bytes())
    subprocess.run(["xdotool", "click", "2"], check=False)
    time.sleep(0.8)
    after = sent_bytes(before)
    check("a middle click with nothing to paste sends nothing", after == [], f"sent={after}")

    # And a paste that carries text still arrives, once, bracketed.
    clipboard_through_a_gesture("BENCH-PASTE")
    before = len(sent_bytes())
    press("ctrl+shift+v")
    time.sleep(0.8)
    after = " ".join(sent_bytes(before))
    hexed = "".join(f"{ord(c):02x} " for c in "BENCH-PASTE").strip()
    check("a paste carrying text arrives", hexed in after, f"sent={after}")
    check(
        "and it arrives once",
        after.count(hexed) == 1,
        f"{after.count(hexed)} occurrences",
    )

    press("ctrl+c")
    before = len(sent_bytes())
    press("ctrl+c")
    time.sleep(0.5)
    # The whole reason copy needs its own chord: this one belongs to the shell.
    check("Ctrl+C still interrupts", "03" in sent_bytes(before), f"sent={sent_bytes(before)}")
    shot("clipboard")


def right_click(wid):
    """Right-click in the middle of the terminal, with the real pointer.

    `drag_over` above says why a synthetic MouseEvent is not an option here either: it
    reaches nothing in WebKitGTK.
    """
    rect = js(
        "(() => { const b = document.querySelector('.xterm-screen').getBoundingClientRect();"
        " return {x: Math.round(b.left + b.width/2), y: Math.round(b.top + b.height/2)}; })()"
    )
    geo = x("xdotool", "getwindowgeometry", "--shell", wid)
    org = dict(l.split("=", 1) for l in geo.splitlines() if "=" in l)
    subprocess.run(
        ["xdotool", "mousemove",
         str(int(org["X"]) + rect["x"]), str(int(org["Y"]) + rect["y"])],
        check=False,
    )
    subprocess.run(["xdotool", "click", "3"], check=False)
    time.sleep(1.0)


def pick_copy_mode(name):
    """Choose a copy convention in Settings, by test id, and close Settings.

    Through the UI and not by writing the document: the document is not an editing
    surface, and this is also the path a person takes.
    """
    js("document.querySelector('[data-testid=vault-pastille]')?.click(); 1")
    time.sleep(0.4)
    js("document.querySelector('[data-testid=pastille-settings]')?.click(); 1")
    time.sleep(0.6)
    js("document.querySelector('[data-testid=settings-nav-clipboard]')?.click(); 1")
    time.sleep(0.4)
    js("document.querySelector('[data-testid=copy-mode]')?.click(); 1")
    time.sleep(0.4)
    js(f"document.querySelector('[data-testid=copy-mode-{name}]')?.click(); 1")
    time.sleep(0.5)
    chosen = js("document.querySelector('[data-testid=copy-mode]')?.textContent")
    # Escape is not enough here: the dropdown closed on it, not the screen. The close
    # button is the one the person uses, and it is found by its label rather than its
    # position so a rearranged header does not break this.
    press("Escape")
    time.sleep(0.3)
    js(
        "(() => { const b = Array.from(document.querySelectorAll('button'))"
        "   .find(b => /settings|fermer|close/i.test(b.getAttribute('aria-label') || ''));"
        " if (b) b.click(); return !!b; })()"
    )
    time.sleep(0.8)
    return chosen


def scenario_rightpaste(wid):
    """`selectRightPaste`, the mode that reproduces PuTTY, on the engine that ships.

    IT DID NOTHING AT ALL, and the reason is here rather than in the decision table. The
    paste half has no native event to ride: a middle click is served by the engine itself,
    a context menu carries nothing, so the client has to read the clipboard — and reading
    is gated on transient activation. The right button grants it; the `contextmenu` WebKit
    synthesises from that button does not. Measured below, both halves of it, because the
    two have different fixes and only one of them is "move the paste to the mouseup".

    The `clipboard` scenario above could never have caught it: every read it makes happens
    inside a keydown.
    """
    print("\nright-click paste")
    if not js("!!document.querySelector('.xterm-rows')"):
        check("a local terminal opens", open_terminal())
    focus(wid)
    js("document.querySelector('.xterm-helper-textarea')?.focus()")
    time.sleep(0.3)

    # Something on the clipboard, put there the only way this engine allows: from inside a
    # gesture. The page wrote it, which is the case the mode itself produces — a selection
    # the client copied a moment earlier.
    put = clipboard_through_a_gesture("BENCH-RIGHT")
    check("the clipboard holds a known value", put == "ok:BENCH-RIGHT", f"got {put}")

    # ONE right click, and every event it fires asks the same question.
    js(
        "window.__R = {};"
        " window.__cm = (e) => { if (e.type === 'contextmenu') e.preventDefault();"
        "   if (e.type !== 'contextmenu' && e.button !== 2) return;"
        "   const k = e.type; window.__R[k] = 'pending';"
        "   navigator.clipboard.readText().then(v => window.__R[k] = 'ok:' + v)"
        "     .catch(err => window.__R[k] = 'ERR ' + err.name); };"
        " for (const t of ['contextmenu', 'mousedown', 'mouseup'])"
        "   window.addEventListener(t, window.__cm, true); 1"
    )
    right_click(wid)
    time.sleep(1.5)
    res = json.loads(js("JSON.stringify(window.__R)") or "{}")
    js(
        "for (const t of ['contextmenu', 'mousedown', 'mouseup'])"
        " window.removeEventListener(t, window.__cm, true); 1"
    )
    press("Escape")
    check("a right click reaches the page as contextmenu", "contextmenu" in res,
          f"got {sorted(res)}")
    # The one the fix rests on. If this ever breaks, the mode has no paste at all.
    check("the clipboard can be read from the release of that click",
          res.get("mouseup") == "ok:BENCH-RIGHT", f"got {res.get('mouseup')}")
    # And the one that was the bug. A green here would mean WebKit changed and the paste
    # could move back to the gesture it is named after — so it is asserted, not assumed.
    check("but not from inside the context menu, on this engine",
          res.get("contextmenu") == "ERR NotAllowedError", f"got {res.get('contextmenu')}")

    # ── and now the client's own, end to end ─────────────────────────────────────
    chosen = pick_copy_mode("selectRightPaste")
    check("the mode is chosen in Settings",
          chosen == "Select to copy, right click pastes", f"got {chosen}")
    focus(wid)
    js("document.querySelector('.xterm-helper-textarea')?.focus()")
    time.sleep(0.3)

    clipboard_through_a_gesture("BENCH-PUTTY")
    before = len(sent_bytes())
    right_click(wid)
    time.sleep(1.2)
    after = " ".join(sent_bytes(before))
    hexed = "".join(f"{ord(c):02x} " for c in "BENCH-PUTTY").strip()
    check("a right click pastes into the shell", hexed in after, f"sent={after}")
    check("and pastes once", after.count(hexed) == 1, f"{after.count(hexed)} occurrences")

    # The copy half, and the release that goes with it. A selection that stays highlighted
    # after the drag that made it has nothing left to do: it was already copied.
    press("ctrl+c")
    time.sleep(0.3)
    type_text("echo BENCH-RELEASE")
    time.sleep(0.6)
    mid, left = drag_over(wid, "BENCH-RELEASE", mid_drag=True)
    check("dragging the mouse selects something", bool(mid), f"{mid} rects mid-drag")
    got = clipboard_through_a_gesture()
    check("the selection was copied without a chord",
          isinstance(got, str) and "BENCH-RELEASE" in got, f"got {got}")
    # The bug this half fixes: the highlight used to stay after the drag that made it,
    # with nothing left to do about it — it had already been copied.
    check("and the selection is released on the mouseup", left == 0, f"{left} rects left")

    press("ctrl+c")
    shot("rightpaste")


def scenario_rightcopy(wid):
    """`rightCopyPaste`: one gesture, two meanings, on the engine that ships.

    Selecting does nothing on its own; a right click copies the selection and lets it go;
    a right click with nothing selected pastes. The decision is a table
    (`e2e/clipboard-decision-check.mjs`); what only a real engine can answer is whether
    the selection is STILL THERE when the right mouseup arrives. If xterm cleared it on
    the mousedown, every right click would read an empty selection and paste — the mode
    would have exactly one of its two meanings, and the table would still be green.
    """
    print("\nright click copies, then pastes")
    if not js("!!document.querySelector('.xterm-rows')"):
        check("a local terminal opens", open_terminal())
    chosen = pick_copy_mode("rightCopyPaste")
    check("the mode is chosen in Settings", chosen == "Right click copies, then pastes",
          f"got {chosen}")
    focus(wid)
    js("document.querySelector('.xterm-helper-textarea')?.focus()")
    time.sleep(0.3)

    press("ctrl+c")
    time.sleep(0.3)
    type_text("echo BENCH-RIGHTCOPY")
    time.sleep(0.6)

    # Something else on the clipboard first, so "the selection was copied" cannot pass on
    # what was already there.
    clipboard_through_a_gesture("BENCH-STALE")

    # READING THE CLIPBOARD COSTS THE SELECTION. The probe presses a key to get a gesture,
    # and a keystroke clears xterm's selection — which is correct of xterm and fatal to a
    # scenario that reads the clipboard between selecting and right-clicking. So each half
    # gets its own drag, and nothing is read between a drag and the click under test.
    mid, left = drag_over(wid, "BENCH-RIGHTCOPY", mid_drag=True)
    check("dragging selects", bool(mid), f"{mid} rects mid-drag")
    check("and leaves the selection on screen", left > 0, f"{left} rects left")
    got = clipboard_through_a_gesture()
    check("a drag copies nothing by itself", got == "ok:BENCH-STALE", f"got {got}")

    drag_over(wid, "BENCH-RIGHTCOPY")
    before = len(sent_bytes())
    right_click(wid)
    time.sleep(0.8)
    # The selection first, because reading the clipboard would clear it either way.
    gone = js("document.querySelectorAll('.xterm-selection div').length")
    after = " ".join(sent_bytes(before))
    check("the first right click sends nothing to the shell", after == "", f"sent={after}")
    # THE MEASUREMENT THIS SCENARIO EXISTS FOR. Without the release the next right click
    # meets the same selection, copies it again, and the paste is unreachable for ever.
    check("and lets the selection go", gone == 0, f"{gone} rects left")
    got = clipboard_through_a_gesture()
    check("and copied the selection", isinstance(got, str) and "BENCH-RIGHTCOPY" in got,
          f"got {got}")

    before = len(sent_bytes())
    right_click(wid)
    time.sleep(1.2)
    after = " ".join(sent_bytes(before))
    hexed = "".join(f"{ord(c):02x} " for c in "BENCH-RIGHTCOPY").strip()
    check("the second right click pastes what the first copied", hexed in after, f"sent={after}")
    check("and pastes it once", after.count(hexed) == 1, f"{after.count(hexed)} occurrences")

    press("ctrl+c")
    shot("rightcopy")


def scenario_agents(wid):
    """The agent manager on a real desktop, which is the only place it has a local machine.

    A browser is offered none — its "local" would be the instance's container, shared by
    every member — so the browser suite can only hold the absence. THIS is the half that
    cannot be tested anywhere else: a desktop window, in a context with no vault opened
    at all, offering the machine it is running on and probing it.

    The image has no agent CLI installed, so the honest answer is none. That is the
    assertion: "none" has to read as an answer, with the time it was read, rather than as
    an error or a blank panel.
    """
    print("\nagent manager")
    focus(wid)
    opened = js(
        "(() => { const b = document.querySelector('[data-testid=toolbar-agents]');"
        " if (!b) return false; b.click(); return true; })()"
    )
    check("the toolbar opens it", opened is True)
    time.sleep(0.8)
    check("and it is a view", js("!!document.querySelector('[data-testid=agent-manager]')"))

    # The machine that is always there on a desktop, and only on a desktop.
    js("document.querySelector('[data-testid=agent-machine]')?.click(); 1")
    time.sleep(0.4)
    labels = js(
        "Array.from(document.querySelectorAll('[role=option]')).map(o => o.textContent.trim())"
    )
    check("this machine is offered, with no vault open", "This machine" in (labels or []),
          f"got {labels}")
    js(
        "(() => { const o = Array.from(document.querySelectorAll('[role=option]'))"
        "   .find(o => o.textContent.trim() === 'This machine'); if (o) o.click(); })()"
    )
    time.sleep(0.5)
    check("and picking it says it has not been looked at",
          js("!!document.querySelector('[data-testid=agent-not-probed]')"))

    js("document.querySelector('[data-testid=agent-probe]')?.click(); 1")
    time.sleep(3.0)
    err = js("document.querySelector('[data-testid=agent-error]')?.textContent || ''")
    empty = js("document.querySelector('[data-testid=agent-empty]')?.textContent || ''")
    check("probing answers rather than failing", err == "", f"error={err}")
    # No CLI in this image, so none is the truth — and it is said with the time it was
    # read, which is what makes it an answer.
    check("and says none, dated", "This machine" in empty, f"got {empty!r}")
    shot("agents")


def scenario_agentload(wid):
    """The manager under the load it actually meets. Run with RITE_BENCH_AGENTS=1.

    Seventy-odd conversations, in the proportions measured on a real machine: six Claude
    projects, sixty-one Codex rollouts of which exactly one was ever typed into, four
    Grok projects and two Antigravity databases. A manager that reads well on four cards
    says nothing about the one in front of a person.

    It asserts the few things that are facts — the count, the order, that the one Codex
    conversation with a question is first — and then takes a screenshot, because the rest
    of what this scenario is for is a judgement nobody can make from a number.
    """
    print("\nagent manager, loaded")
    focus(wid)
    js("document.querySelector('[data-testid=toolbar-agents]')?.click(); 1")
    time.sleep(0.8)
    # Two calls, because the options are rendered by the click above: asking for them in
    # the same tick asks before React has drawn them.
    js("document.querySelector('[data-testid=agent-machine]')?.click(); 1")
    time.sleep(0.5)
    js(
        "(() => { const o = Array.from(document.querySelectorAll('[role=option]'))"
        "   .find(o => o.textContent.trim() === 'This machine'); if (o) o.click(); })()"
    )
    time.sleep(0.5)
    js("document.querySelector('[data-testid=agent-probe]')?.click(); 1")
    time.sleep(6.0)

    sub = js("document.querySelector('[data-testid=agent-subtitle]')?.textContent || ''")
    check("every conversation is counted", "73 conversations" in sub, f"got {sub!r}")
    bands = js(
        "Array.from(document.querySelectorAll('[data-testid^=agent-band-]'))"
        ".map(b => b.getAttribute('data-testid').replace('agent-band-',''))"
    )
    check("one band per tool that answered", bands == ["claude", "codex", "grok", "antigravity"],
          f"got {bands}")
    first = js(
        "document.querySelector('[data-testid=agent-band-codex] [data-testid^=agent-card-]')"
        "?.textContent || ''"
    )
    # The whole reason the listing asks for a time: this one started in September.
    check("the Codex conversation written last is first", "Reprendre le portage" in first,
          f"got {first[:60]!r}")

    # THE BAND SPLITS WHERE THE INFORMATION DOES. Seven conversations were typed into;
    # the other sixty-six have a date and an id, and they sit behind one line per band
    # rather than in front of the card being looked for.
    count = js("document.querySelectorAll('[data-testid^=agent-card-]').length")
    # Seven were typed into, and six more belong to adapters that do not read a
    # transcript at all — those are drawn plainly, because "no question" would be a
    # statement about Grok that is only true of this client.
    check("only the conversations with a question are drawn", count == 13, f"{count} cards")
    quiet = js(
        "Array.from(document.querySelectorAll('[data-testid^=agent-quiet-]'))"
        # The chevron is the first child and carries no words; the count is the line.
        ".map(b => b.textContent.replace(/[^0-9a-zA-Z ]/g, '').trim())"
    )
    check("and the rest are one line per band, counted",
          quiet == ["60 sessions with no question"],
          f"got {quiet}")
    shot("agentload-stacked")

    js("document.querySelector('[data-testid=agent-quiet-codex]')?.click(); 1")
    time.sleep(0.6)
    opened = js("document.querySelectorAll('[data-testid^=agent-card-]').length")
    check("opening one shows them, without hiding anything else", opened == 73, f"{opened} cards")
    shot("agentload-opened")
    js("document.querySelector('[data-testid=agent-quiet-codex]')?.click(); 1")
    time.sleep(0.4)

    # And the filter that answers "only November", on the load that needs it.
    js("document.querySelector('[data-testid=agent-since]')?.click(); 1")
    time.sleep(0.4)
    js(
        "(() => { const o = Array.from(document.querySelectorAll('[role=option]'))"
        "   .find(o => /24 hours/.test(o.textContent)); if (o) o.click(); })()"
    )
    time.sleep(0.6)
    sub = js("document.querySelector('[data-testid=agent-subtitle]')?.textContent || ''")
    check("the count still names what the machine holds", "73 conversations" in sub, f"got {sub!r}")
    shot("agentload-since")
    js("document.querySelector('[data-testid=agent-since]')?.click(); 1")
    time.sleep(0.4)
    js(
        "(() => { const o = Array.from(document.querySelectorAll('[role=option]'))"
        "   .find(o => /Any time/.test(o.textContent)); if (o) o.click(); })()"
    )
    time.sleep(0.4)

    # NOTHING HERE MAY BE ENRICHED, because this window has no vault (ADR 0022 §6, as
    # 0.2.9 amends it). A name, a colour and a label are what Rite REMEMBERS about
    # somebody else's conversation, and they are sealed under a key — so with no vault
    # there is nowhere honest to put them and the gestures are not drawn at all.
    #
    # THE ABSENCE IS THE ASSERTION, and it needs the line beside it: a screen that
    # quietly loses its buttons reads as broken, which is why the manager says why once,
    # where the count is.
    check(
        "no card offers to be renamed with no vault",
        js("document.querySelectorAll('[data-testid^=agent-rename-]').length") == 0,
    )
    check(
        "and the screen says why rather than leaving a hole",
        js("!!document.querySelector('[data-testid=agent-read-only]')"),
    )
    said = js("document.querySelector('[data-testid=agent-read-only]')?.textContent || ''")
    check("the line names the vault", "vault" in said.lower() or "coffre" in said.lower(),
          f"got {said!r}")

    # AND EVERYTHING THAT READS STILL WORKS, which is the other half of the rule: the
    # cards are there, they can be opened, and a conversation can be resumed. Running an
    # agent is not governed — anyone who can open a terminal pane types the same line.
    check("the cards are still listed",
          js("document.querySelectorAll('[data-testid^=agent-card-]').length") > 0)
    check("and a conversation can still be resumed",
          js("!!document.querySelector('[data-testid^=agent-resume-]')"))
    first_card = js(
        "document.querySelector('[data-testid^=agent-card-]')"
        "?.getAttribute('data-testid') || ''"
    )
    js(f"document.querySelector('[data-testid=\"{first_card}\"]')?.click(); 1")
    time.sleep(0.6)
    check("the detail panel opens", js("!!document.querySelector('[data-testid=agent-detail]')"))
    check(
        "and offers no Modify",
        js("!!document.querySelector('[data-testid=agent-detail-rename]')") is False,
    )
    shot("agentload-readonly")

    # THE FILTERS THAT NARROW BY WHAT A PERSON WROTE — by name, by label — are not
    # exercised here any more, and cannot be: they need marks, marks need a vault, and
    # this window has none. `label-field.spec.ts` and `agent-cards.spec.ts` drive both
    # against a vault in chromium; what is left for a WebKitGTK bench to say about them
    # is geometry, which `scenario_design` measures on a window that opens one.

    # EVERY MACHINE AT ONCE, which is the entry no single-machine tool has. It never
    # probes: it is every answer already held, so with one machine read it says one.
    js("document.querySelector('[data-testid=agent-machine]')?.click(); 1")
    time.sleep(0.5)
    js(
        "(() => { const o = Array.from(document.querySelectorAll('[role=option]'))"
        "   .find(o => o.textContent.trim() === 'All machines'); if (o) o.click(); })()"
    )
    time.sleep(0.8)
    sub = js("document.querySelector('[data-testid=agent-subtitle]')?.textContent || ''")
    check("all machines speaks for what has been read",
          "73 conversations across 1 machines" in sub, f"got {sub!r}")
    # And it asks nothing: fanning a probe across the library would be one SSH round
    # trip per machine behind a view that opened by itself.
    check("and offers no probe of its own",
          js("!document.querySelector('[data-testid=agent-probe]')"))
    shot("agentload-all")
    js("document.querySelector('[data-testid=agent-machine]')?.click(); 1")
    time.sleep(0.5)
    js(
        "(() => { const o = Array.from(document.querySelectorAll('[role=option]'))"
        "   .find(o => o.textContent.trim() === 'This machine'); if (o) o.click(); })()"
    )
    time.sleep(0.6)

    # CLICKING A CARD OPENS WHAT IS KNOWN ABOUT IT, beside the list rather than over it.
    js(
        "(() => { const c = document.querySelector('[data-testid^=agent-card-]');"
        " if (c) c.click(); })()"
    )
    time.sleep(0.6)
    check("a card opens a detail", js("!!document.querySelector('[data-testid=agent-detail]')"))
    facts = js("document.querySelector('[data-testid=agent-detail]')?.textContent || ''")
    # What a listing gave, and nothing it did not: the resume line is the fact a person
    # cannot get anywhere else, because the adapter built it.
    check("and it carries the line that resumes it", "claude --resume" in facts, f"got {facts[:80]!r}")

    # THE FACTS AND THE ACTIONS FIRST, THE PROMPT LAST. A first message can be a pasted
    # file, and four thousand characters at the top of the panel pushed all five buttons
    # off the bottom of it — so opening a card meant scrolling before anything could be
    # done. Asserted as an ORDER in the document rather than as a pixel, because that is
    # the decision; the screenshot beside it is for the rest.
    order = js(
        "(() => { const d = document.querySelector('[data-testid=agent-detail]');"
        " const a = d.querySelector('[data-testid=agent-detail-resume]');"
        " const p = d.querySelector('[data-testid=agent-detail-ask]');"
        " if (!a || !p) return 'missing';"
        " return (a.compareDocumentPosition(p) & Node.DOCUMENT_POSITION_FOLLOWING)"
        "   ? 'actions first' : 'prompt first'; })()"
    )
    check("the actions come before the prompt", order == "actions first", f"got {order!r}")
    shot("agentload-detail")
    js("document.querySelector('[data-testid=agent-detail-close]')?.click(); 1")
    time.sleep(0.4)

    # AND THE FOLD IS MEASURED, NOT GUESSED. One of the seeded conversations opens with a
    # pasted file; the short ones must not grow a "see more" that reveals nothing.
    def open_card_with(needle):
        return js(
            "(() => { const c = Array.from(document.querySelectorAll('[data-testid^=agent-card-]'))"
            f"   .find(c => c.textContent.includes({needle!r})); if (!c) return false;"
            " c.click(); return true; })()"
        )

    check("the pasted-file conversation is on screen", open_card_with("Voici le diff complet") is True)
    time.sleep(0.6)
    folded = js(
        "(() => { const p = document.querySelector('[data-testid=agent-detail-ask]');"
        " return p ? p.scrollHeight > p.clientHeight + 1 : null; })()"
    )
    check("a long prompt arrives folded", folded is True, f"got {folded}")
    check("and offers to unfold it", js("!!document.querySelector('[data-testid=agent-detail-ask-more]')"))
    js("document.querySelector('[data-testid=agent-detail-ask-more]')?.click(); 1")
    time.sleep(0.4)
    whole = js(
        "(() => { const p = document.querySelector('[data-testid=agent-detail-ask]');"
        " return p ? p.scrollHeight <= p.clientHeight + 1 : null; })()"
    )
    check("unfolded, the whole prompt is there", whole is True, f"got {whole}")
    shot("agentload-prompt")
    js("document.querySelector('[data-testid=agent-detail-close]')?.click(); 1")
    time.sleep(0.4)

    check("a short conversation is on screen", open_card_with("Question 1 sur") is True)
    time.sleep(0.6)
    check("a short prompt grows no control",
          js("!document.querySelector('[data-testid=agent-detail-ask-more]')"))

    # WHAT THE MACHINE SAYS NOW, read when the card was clicked and kept nowhere. A branch
    # is the example and the rule is general: anything that is a property of the machine
    # rather than of the file is asked for on the gesture, because shown on a card it would
    # be read as current and go stale the moment someone switches branches.
    #
    # The proof is the switch itself: this repository is in the throwaway home, so the
    # bench is allowed to move it between two looks at the SAME conversation.
    repo = os.path.join(os.environ.get("HOME", ""), "repo")

    def live_text():
        for _ in range(40):
            out = js("document.querySelector('[data-testid=agent-detail-live]')?.textContent || ''")
            if out and "Reading" not in out:
                return out
            time.sleep(0.25)
        return out

    out = live_text()
    check("the machine answers with the branch it is on", "main" in out, f"got {out!r}")
    check("and whether the tree is clean", "clean" in out or "uncommitted" in out, f"got {out!r}")
    check("and names the directory it asked about", repo in out, f"got {out!r}")

    # Moved on the machine, behind the panel's back.
    x("git", "-C", repo, "checkout", "-q", "-b", "hotfix")
    js("document.querySelector('[data-testid=agent-detail-live-again]')?.click(); 1")
    time.sleep(0.5)
    out = live_text()
    check("asking again follows the machine", "hotfix" in out, f"got {out!r}")

    # AND NOTHING IS KEPT: closing and reopening the same card asks the machine again
    # rather than showing what the last look found.
    x("git", "-C", repo, "checkout", "-q", "main")
    js("document.querySelector('[data-testid=agent-detail-close]')?.click(); 1")
    time.sleep(0.4)
    check("the same card reopens", open_card_with("Question 1 sur") is True)
    time.sleep(0.5)
    out = live_text()
    check("and it is read again, not remembered", "main" in out and "hotfix" not in out,
          f"got {out!r}")
    shot("agentload-live")

    # The other answer the panel has to be able to give, on the conversation seeded with a
    # directory that does not exist. "Not a git repository" there would be false.
    js("document.querySelector('[data-testid=agent-detail-close]')?.click(); 1")
    time.sleep(0.4)
    check("the conversation with a vanished directory is on screen",
          open_card_with("Question 2 sur") is True)
    time.sleep(0.5)
    out = live_text()
    check("a directory that is gone says so, and not 'no repository'",
          "gone" in out.lower() and "repositor" not in out.lower(), f"got {out!r}")
    js("document.querySelector('[data-testid=agent-detail-close]')?.click(); 1")
    time.sleep(0.4)
    check("back on the one being deleted", open_card_with("Question 1 sur") is True)
    time.sleep(0.6)

    # DELETING ONE IS NOT OFFERED HERE, and that is the assertion. Removing a
    # conversation is the strongest modification on this surface, so it goes with the
    # rest of them when no vault is open (ADR 0033). The removal itself — the `rm` landing
    # on the machine, the card going with it, and the name leaving the document Rite owns
    # — is driven in `scenario_design`, which opens a vault on the way in.
    check(
        "deleting is not offered without a vault",
        js("!document.querySelector('[data-testid=agent-detail-delete]')"),
    )
    js("document.querySelector('[data-testid=agent-detail-close]')?.click(); 1")
    time.sleep(0.4)

    # STARTING ONE, which is the other half: the tool run with no arguments, in the
    # directory that was named. The seeded fake binary prints its own `$PWD` and stays
    # up, so the pane itself says whether the directory arrived.
    js("document.querySelector('[data-testid=agent-new-claude]')?.click(); 1")
    time.sleep(0.6)
    check("a band offers to start one", js("!!document.querySelector('[data-testid=agent-new-dialog]')"))
    js(
        "(() => { const i = document.querySelector('[data-testid=agent-new-cwd]');"
        " const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;"
        " set.call(i, 'relative/path');"
        " i.dispatchEvent(new Event('input', { bubbles: true })); })()"
    )
    time.sleep(0.4)
    check("a relative directory is refused before the machine sees it",
          js("!!document.querySelector('[data-testid=agent-new-start]')?.disabled"))
    js(
        "(() => { const i = document.querySelector('[data-testid=agent-new-cwd]');"
        " const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;"
        f" set.call(i, {os.environ.get('HOME', '/root') + '/.codex'!r});"
        " i.dispatchEvent(new Event('input', { bubbles: true })); })()"
    )
    time.sleep(0.4)
    shot("agentload-new")
    js("document.querySelector('[data-testid=agent-new-start]')?.click(); 1")
    time.sleep(3.0)
    pane = "\n".join(screen_text())
    check("the agent started where it was told",
          "cwd=" in pane and "/.codex" in pane, f"got {pane[-200:]!r}")
    shot("agentload-started")

    js("document.querySelector('[data-testid=toolbar-agents]')?.click(); 1")
    time.sleep(0.8)
    js("document.querySelector('[data-testid=agent-layout-rail]')?.click(); 1")
    time.sleep(0.6)
    shot("agentload-rail")


def scenario_design(wid):
    """WHAT ONLY THE REAL WEBVIEW CAN BREAK — geometry, in the binary, under WebKitGTK.

    Run with RITE_BENCH_AGENTS=1, which seeds the conversations this needs.

    Playwright drives the same React bundle this window renders, and that is where almost
    every design regression is catchable. What it cannot say is whether WEBKITGTK lays it
    out the same way: Playwright's chromium is not the engine that ships.

    This exists because a defect got through exactly there. The label list was a popover,
    absolutely positioned, inside a dialog whose body SCROLLS — and a scrolling box clips
    an absolutely-positioned child, so the list opened and was cut off after one row. No
    z-index reaches that; the clip is the overflow. It was found in a screenshot somebody
    took, which is not a way to find things.

    THE MODIFY DIALOG AND NOT THE MACHINE FORM: it is the screen the defect was actually
    seen on, and the field in it is the same component either way.

    IT OPENS A VAULT FIRST, which it did not have to before 0.2.9. A name, a colour and a
    label are sealed under a key, so with no vault the manager offers no Modify at all and
    there is no dialog to measure (`a_window_with_no_vault_keeps_no_marks_and_no_words`
    holds that at the route, and `scenario_agentload` holds it on the screen). So this one
    sets a master password on the way in — which is also closer to the window a reader is
    looking at when they hit this geometry.

    IT LEAVES THE VAULT OPEN BEHIND IT, and `bench.py` runs the scenarios named on the
    command line in order against ONE Rite process. So `design` before `agentload` breaks
    `agentload`, whose own claim is that no card offers to be renamed WITHOUT a vault. No
    scenario mutated vault state before 0.2.9 and order never mattered; it does now.

    Everything else belongs in the Playwright suite, which is faster and runs every gate.
    """
    print("\ndesign — geometry in the real webview")
    focus(wid)

    # A VAULT FIRST, because what this measures lives behind one. The setup screen is a
    # modal on the workspace (base-first, ADR 0014), reached from the vault pastille; its
    # two password fields are `#password` and `#confirmPassword`, and the submit is the
    # form's only one. Driven by id rather than by test id because this screen has none —
    # it is the first thing a person ever sees and nothing automated had needed it.
    js("document.querySelector('[data-testid=vault-pastille]')?.click(); 1")
    time.sleep(0.5)
    js(
        "(() => { const b = Array.from(document.querySelectorAll('button'))"
        "   .find(b => /vault/i.test(b.textContent || '')); if (b) b.click(); })()"
    )
    time.sleep(0.8)
    if js("!!document.querySelector('#password')"):
        for sel, value in (("#password", "bench-vault-123"), ("#confirmPassword", "bench-vault-123")):
            js(
                "(() => { const i = document.querySelector('" + sel + "');"
                " const set = Object.getOwnPropertyDescriptor("
                "   window.HTMLInputElement.prototype, 'value').set;"
                " set.call(i, 'bench-vault-123');"
                " i.dispatchEvent(new Event('input', { bubbles: true })); })()"
            )
            time.sleep(0.3)
        js("document.querySelector('form button[type=submit]')?.click(); 1")
        time.sleep(2.5)
    def probe_this_machine():
        """The manager, this machine, probed. Needed twice: a reload closes all of it."""
        js("document.querySelector('[data-testid=toolbar-agents]')?.click(); 1")
        time.sleep(0.8)
        js("document.querySelector('[data-testid=agent-machine]')?.click(); 1")
        time.sleep(0.5)
        js(
            "(() => { const o = Array.from(document.querySelectorAll('[role=option]'))"
            "   .find(o => o.textContent.trim() === 'This machine'); if (o) o.click(); })()"
        )
        time.sleep(0.5)
        js("document.querySelector('[data-testid=agent-probe]')?.click(); 1")
        time.sleep(3.0)

    probe_this_machine()

    # CHECKED HERE, AND NOT BEFORE THE MANAGER EXISTS. `agent-read-only` is the line the
    # manager draws when it holds no key, so it is absent from a document that has no
    # manager in it — asking before opening one reads absent either way and passes on a
    # window with no vault at all, which is the assertion agreeing with a default.
    check(
        "a vault is open, which is what a name and a label need",
        js("!document.querySelector('[data-testid=agent-read-only]')"),
    )

    cards = js("document.querySelectorAll('[data-testid^=agent-card-]').length")
    if not check("the probe found conversations to act on", cards > 0, f"{cards} cards"):
        shot("design-no-cards")
        return

    # Open the dialog that holds the field.
    js(
        "(() => { const b = document.querySelector('[data-testid^=agent-rename-]');"
        " if (b) b.click(); })()"
    )
    time.sleep(0.8)
    if not check(
        "the modify dialog opens",
        js("!!document.querySelector('[data-testid=agent-labels-input]')"),
    ):
        shot("design-no-dialog")
        return

    # FOCUS AND THEN CLICK, and the order matters here in a way it does not in chromium:
    # `HTMLElement.click()` dispatches a click but is not required to move focus, and the
    # list opens on focus. A person clicking with a mouse focuses; a script calling
    # `.click()` may not. Reported either way below, so a failure says which of the two it
    # was rather than leaving the reader to guess.
    js(
        "(() => { const i = document.querySelector('[data-testid=agent-labels-input]');"
        " i.focus(); i.click(); return 1; })()"
    )
    time.sleep(0.5)
    focused = js("document.activeElement?.dataset?.testid || document.activeElement?.tagName")
    check("the field takes focus in this engine", focused == 'agent-labels-input', f"active: {focused}")
    # The caret is the other way in, and it does not depend on focus at all.
    if not js("!!document.querySelector('[data-testid=agent-labels-list]')"):
        js("document.querySelector('[data-testid=agent-labels-toggle]')?.click(); 1")
        time.sleep(0.4)
        check(
            "and the caret opens it when focus did not",
            js("!!document.querySelector('[data-testid=agent-labels-list]')"),
        )

    # THE DEFECT, MEASURED: does what opened fit inside whatever scrolls above it?
    cut = js(
        "(() => { const l = document.querySelector('[data-testid=agent-labels-list]');"
        " if (!l) return 'missing';"
        " const r = l.getBoundingClientRect();"
        " if (r.height < 4) return 'collapsed';"
        " let a = l.parentElement;"
        " while (a) { const s = getComputedStyle(a);"
        "   if (/auto|scroll|hidden/.test(s.overflowY)) { const ar = a.getBoundingClientRect();"
        "     return r.bottom > ar.bottom + 1 ? Math.round(r.bottom - ar.bottom) : 0; }"
        "   a = a.parentElement; }"
        " return 0; })()"
    )
    check("the list opens and nothing above it cuts it off", cut == 0, f"cut by {cut}")

    # WORDS FIRST, OR THE MEASUREMENT IS OF NOTHING. This window opens with no vault, so
    # the vocabulary starts empty and an empty list is 33px — which passes a "does not
    # grow" check whether the cap works or not. That is the assertion agreeing with a
    # default, so the scenario declares enough words for the list to be wrong about.
    #
    # Declared through the route Settings writes, because the field cannot invent a word:
    # on a machine with no vault that list is a file this computer owns, which is the one
    # place a word is declared in this context.
    js(
        "fetch('/api/admin/labels', { method: 'PUT',"
        " headers: { 'content-type': 'application/json' },"
        " body: JSON.stringify({ labels: ["
        + ", ".join(f"'bench-{i}'" for i in range(8))
        + "] }) }).then(r => r.status)"
    )
    time.sleep(0.8)
    js("location.reload(); 1")
    time.sleep(3.0)
    # THE RELOAD CLOSED THE MANAGER, so the way back in is the way in. A card id captured
    # before it would name an element this document never had.
    probe_this_machine()
    js(
        "(() => { const b = document.querySelector('[data-testid^=agent-rename-]');"
        " if (b) b.click(); })()"
    )
    time.sleep(0.8)
    js("document.querySelector('[data-testid=agent-labels-input]')?.click(); 1")
    time.sleep(0.5)

    rows = js("document.querySelectorAll('[data-testid^=agent-labels-row-]').length")
    check("the declared words are rows", rows >= 8, f"{rows} rows")
    tall = js(
        "(() => { const l = document.querySelector('[data-testid=agent-labels-list]');"
        " return l ? Math.round(l.getBoundingClientRect().height) : -1; })()"
    )
    # Six rows of room, then it scrolls inside itself rather than pushing Save off the end.
    check("the list stops at six rows and scrolls", 120 < tall <= 190, f"{tall}px")
    check(
        "and the rest is reachable by scrolling it",
        js(
            "(() => { const l = document.querySelector('[data-testid=agent-labels-list]');"
            " return !!l && l.scrollHeight > l.clientHeight; })()"
        ),
    )

    # Re-measured with the list at full height, which is when a clip would actually bite.
    cut = js(
        "(() => { const l = document.querySelector('[data-testid=agent-labels-list]');"
        " if (!l) return 'missing';"
        " const r = l.getBoundingClientRect(); let a = l.parentElement;"
        " while (a) { const s = getComputedStyle(a);"
        "   if (/auto|scroll|hidden/.test(s.overflowY)) { const ar = a.getBoundingClientRect();"
        "     return r.bottom > ar.bottom + 1 ? Math.round(r.bottom - ar.bottom) : 0; }"
        "   a = a.parentElement; }"
        " return 0; })()"
    )
    check("and a full list is still not cut off", cut == 0, f"cut by {cut}")

    # AND THE DIALOG'S OWN CONTROLS STILL TAKE THEIR CLICKS with the list open, which is
    # the other half of the same question: `elementFromPoint` reads hit-testing directly,
    # where a click cannot tell "covered" apart from "not there".
    covered = js(
        "(() => { const d = document.querySelector('[data-testid=agent-rename-dialog]');"
        " if (!d) return ['no dialog'];"
        " const out = [];"
        " for (const b of Array.from(d.querySelectorAll('button'))) {"
        "   const r = b.getBoundingClientRect(); if (!r.width || !r.height) continue;"
        "   const x = r.left + r.width / 2, y = r.top + r.height / 2;"
        "   if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) continue;"
        # Scrolled away inside a list is not covered. `e2e/tests/support/hitTest.ts`
        # carries the same rule and the reasoning for it.
        "   let clipped = false;"
        "   for (let a = b.parentElement; a; a = a.parentElement) {"
        "     const cs = getComputedStyle(a);"
        "     if (!/auto|scroll/.test(cs.overflowY) && !/auto|scroll/.test(cs.overflowX)) continue;"
        "     const ar = a.getBoundingClientRect();"
        "     clipped = y < ar.top || y > ar.bottom || x < ar.left || x > ar.right; break; }"
        "   if (clipped) continue;"
        "   const hit = document.elementFromPoint(x, y);"
        "   if (hit !== b && !b.contains(hit) && !(hit && hit.contains(b)))"
        "     out.push((b.textContent || '?').trim().slice(0, 16)); }"
        " return out; })()"
    )
    check("every control in the dialog receives its own clicks", covered == [], f"{covered}")
    print("  shot     ", shot("design-labels"))

    # AND WHAT A REMOVAL DOES ON DISK, which moved here when the window that used to
    # drive it stopped being allowed to: deleting a conversation is a modification, so it
    # needs the vault this scenario now opens. The file is read back off the disk, because
    # a screen that dropped the row without the `rm` landing would pass every assertion
    # that only looks at the screen.
    js("document.querySelector('[data-testid=agent-detail-close]')?.click(); 1")
    time.sleep(0.3)
    first = js(
        "document.querySelector('[data-testid^=agent-card-]')"
        "?.getAttribute('data-testid') || ''"
    )
    js(f"document.querySelector('[data-testid=\"{first}\"]')?.click(); 1")
    time.sleep(0.8)
    path = js(
        "(() => { const d = document.querySelector('[data-testid=agent-detail]');"
        " const m = d && d.textContent.match(/\\/[^\\s]*\\.jsonl/); return m ? m[0] : ''; })()"
    )
    if check("the panel names the file it would remove", path.endswith(".jsonl"), f"got {path!r}"):
        before = js("document.querySelectorAll('[data-testid^=agent-card-]').length")
        js("document.querySelector('[data-testid=agent-detail-delete]')?.click(); 1")
        time.sleep(0.6)
        asked = js("document.querySelector('[data-testid=confirm-dialog]')?.textContent || ''")
        # The path is IN the question, because it is the fact that settles it: one file,
        # on one machine, named rather than described.
        check("delete asks first, and names the file", path in asked, f"got {asked[:120]!r}")
        js("document.querySelector('[data-testid=confirm-cancel]')?.click(); 1")
        time.sleep(0.6)
        check(
            "and a cancel removes nothing",
            os.path.exists(path)
            and js("document.querySelectorAll('[data-testid^=agent-card-]').length") == before,
        )

        js("document.querySelector('[data-testid=agent-detail-delete]')?.click(); 1")
        time.sleep(0.6)
        js("document.querySelector('[data-testid=confirm-accept]')?.click(); 1")
        time.sleep(2.0)
        check("the file is gone", not os.path.exists(path), path)
        after = js("document.querySelectorAll('[data-testid^=agent-card-]').length")
        check("and the card went with it", after == before - 1, f"{before} -> {after}")
        check(
            "and the panel closed on what no longer exists",
            js("!document.querySelector('[data-testid=agent-detail]')"),
        )
        shot("design-deleted")


def scenario_chords(wid):
    """The default chords, pressed as real keys in WebKitGTK.

    The browser suite runs Chromium, and two engines disagree about keys: WebKitGTK reports
    Shift+Tab as `key: 'Unidentified'`, so Ctrl+Shift+Tab shipped dead in 0.2.10 while
    every Playwright test of it passed. This presses the chords the way a person does.

    Locked first, with no vault, because the workspace works without one (base-first,
    ADR 0014) and these chords used to switch off there; then with a vault open.
    """
    print("\nchords — real keys in the real webview")
    for i in range(3):
        check(f"terminal {i + 1} opens", open_terminal())
    focus(wid)
    tabs = "JSON.stringify([...document.querySelectorAll('[data-testid=tab]')].map(t => t.dataset.active === 'true'))"
    palette = "!!document.querySelector('[data-testid=command-palette]')"

    def active():
        return json.loads(js(tabs)).index(True)

    def walk(state):
        js("document.querySelector('.xterm-helper-textarea')?.focus(); 1")
        start = active()
        press("ctrl+Tab")
        check(f"{state}: Ctrl+Tab steps right", active() == (start + 1) % 3, f"{start} -> {active()}")
        press("ctrl+shift+Tab")
        check(f"{state}: Ctrl+Shift+Tab steps back", active() == start, f"-> {active()}")
        press("ctrl+shift+space")
        check(f"{state}: Ctrl+Shift+Space opens the palette", js(palette))
        press("Escape")
        check(f"{state}: Escape closes it", not js(palette))

    walk("no vault")

    # A vault, through the same screens a person meets: the sidebar's button, the dialog's
    # submit, then the master password twice.
    click_text("Create local vault")
    time.sleep(0.8)
    js(
        "(() => { const bs = Array.from(document.querySelectorAll('button'))"
        "   .filter(b => (b.textContent || '').trim() === 'Create vault');"
        " bs[bs.length - 1]?.click(); })()"
    )
    time.sleep(1.5)
    for sel in ("#password", "#confirmPassword"):
        js(
            "(() => { const i = document.querySelector('" + sel + "'); if (!i) return;"
            " Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')"
            "   .set.call(i, 'bench-vault-123');"
            " i.dispatchEvent(new Event('input', { bubbles: true })); })()"
        )
        time.sleep(0.3)
    js("document.querySelector('form button[type=submit]')?.click(); 1")
    time.sleep(2.5)
    check("a vault is open", js("!!document.querySelector('[data-testid=vault-pastille]') && !document.querySelector('[data-testid=vault-primary-action]')"))
    # The window moves onto the new vault and starts with no pane, so three again.
    for i in range(3):
        check(f"terminal {i + 1} opens in the vault", open_terminal())
    focus(wid)
    walk("vault open")

    # Ctrl+Alt+arrows between panes. Measured as the terminal holding the keyboard, not the
    # ring: a split used to leave the ring on the new pane and the keys in the old one.
    held = "[...document.querySelectorAll('.xterm')].findIndex(e => e.contains(document.activeElement))"
    count = "document.querySelectorAll('.xterm').length"
    before = js(count)
    press("ctrl+shift+h")
    time.sleep(2.5)
    check("Ctrl+Shift+H splits the pane", js(count) == before + 1, f"{before} -> {js(count)}")
    right = js(held)
    # DOM order is left, right: the new pane is at the old count.
    check("the new pane holds the keyboard", right == before, f"index {right}")
    press("ctrl+alt+Left")
    check("Ctrl+Alt+Left moves the keyboard left", js(held) == right - 1, f"{right} -> {js(held)}")
    press("ctrl+alt+Right")
    check("Ctrl+Alt+Right moves it back", js(held) == right, f"-> {js(held)}")
    shot("chords")


def api(method, path, body=None, raw=None, timeout=30):
    """Call the client's own server from inside the page, with the page's token."""
    if raw is not None:
        payload = f", body: {json.dumps(raw)}, headers: {{authorization: 'Bearer ' + window.__RITE_TOKEN__}}"
    elif body is not None:
        payload = (", headers: {'content-type': 'application/json', authorization: 'Bearer ' + window.__RITE_TOKEN__},"
                   f" body: {json.dumps(json.dumps(body))}")
    else:
        payload = ", headers: {authorization: 'Bearer ' + window.__RITE_TOKEN__}"
    return js(
        f"(async () => {{ const r = await fetch({json.dumps(path)}, {{method: {json.dumps(method)}{payload}}});"
        " const t = await r.text(); let v = t; try { v = JSON.parse(t); } catch (e) {}"
        " return {status: r.status, body: v}; })()",
        timeout=timeout,
    )


def create_local_vault():
    """A vault through the screens a person meets: the sidebar's button, the dialog's
    submit, then the master password twice."""
    click_text("Create local vault")
    time.sleep(0.8)
    js(
        "(() => { const bs = Array.from(document.querySelectorAll('button'))"
        "   .filter(b => (b.textContent || '').trim() === 'Create vault');"
        " bs[bs.length - 1]?.click(); })()"
    )
    time.sleep(1.5)
    for sel in ("#password", "#confirmPassword"):
        js(
            "(() => { const i = document.querySelector('" + sel + "'); if (!i) return;"
            " Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')"
            "   .set.call(i, 'bench-vault-123');"
            " i.dispatchEvent(new Event('input', { bubbles: true })); })()"
        )
        time.sleep(0.3)
    js("document.querySelector('form button[type=submit]')?.click(); 1")
    time.sleep(2.5)
    return js("!!document.querySelector('[data-testid=vault-pastille]')"
              " && !document.querySelector('[data-testid=vault-primary-action]')")


def real_drag(wid, src_selector, dst_selector, shift=False):
    """Drag with the real pointer, from the middle of one element to the middle of
    another. WebKitGTK starts an HTML5 drag from GTK's own motion events, so it is a
    pointer that has to move, in steps, with the button held — not dispatched events."""
    rects = js(
        "(() => { const r = (s) => { const e = document.querySelector(s); if (!e) return null;"
        " const b = e.getBoundingClientRect(); return {x: Math.round(b.left + b.width/2),"
        " y: Math.round(b.top + b.height/2)}; };"
        f" return {{src: r({json.dumps(src_selector)}), dst: r({json.dumps(dst_selector)})}}; }})()"
    )
    if not rects or not rects["src"] or not rects["dst"]:
        return False
    geo = x("xdotool", "getwindowgeometry", "--shell", wid)
    org = dict(l.split("=", 1) for l in geo.splitlines() if "=" in l)
    ox, oy = int(org["X"]), int(org["Y"])
    sx, sy = ox + rects["src"]["x"], oy + rects["src"]["y"]
    dx, dy = ox + rects["dst"]["x"], oy + rects["dst"]["y"]
    subprocess.run(["xdotool", "mousemove", str(sx), str(sy)], check=False)
    subprocess.run(["xdotool", "mousedown", "1"], check=False)
    time.sleep(0.3)
    steps = 12
    for i in range(1, steps + 1):
        # Shift goes down once the drag is under way: held before the button, the engine
        # takes it for a selection and never starts a drag (WebKitGTK and Chromium alike).
        if shift and i == 3:
            subprocess.run(["xdotool", "keydown", "shift"], check=False)
        subprocess.run(["xdotool", "mousemove",
                        str(sx + (dx - sx) * i // steps), str(sy + (dy - sy) * i // steps)], check=False)
        time.sleep(0.08)
    time.sleep(0.4)
    subprocess.run(["xdotool", "mouseup", "1"], check=False)
    if shift:
        subprocess.run(["xdotool", "keyup", "shift"], check=False)
    time.sleep(1.5)
    return True


def files_setup(wid, title):
    """A vault, a machine on the harness, its files opened side by side. Returns what the
    checks need: the SFTP session id and home, and the name of a local file to move."""
    print(f"\n{title}")
    focus(wid)
    check("a vault is created", create_local_vault())

    api("PUT", "/api/settings/host_key_verification_mode", {"value": "accept"})
    col = api("POST", "/api/local/collections", {"name": "bench-files"})
    check("a collection is created", col["status"] in (200, 201), str(col))
    machine = api("POST", f"/api/local/collections/{col['body']['id']}/machines", {
        "name": "harness", "protocol": "ssh", "hostname": "127.0.0.1", "port": 2222,
        "username": "riteuser", "authMethod": {"type": "password", "password": "ritepass123"},
        "color": None, "icon": None, "folder": None, "notes": None,
        "sshKeepAliveOverride": None, "sshKeepAliveInterval": None, "preconnect": None,
        "jump": None, "forwards": [], "hc": None,
    })
    check("a machine is created", machine["status"] in (200, 201), str(machine)[:200])
    machine_id = machine["body"]["id"] if isinstance(machine["body"], dict) else None

    stamp = str(int(time.time()))
    local_name = f"bench-drag-{stamp}.txt"
    with open(f"/bench/{local_name}", "w") as f:
        f.write("dragged in webkitgtk\n")
    remote_name = f"bench-sent-{stamp}.txt"
    side = api("POST", "/api/sftp/open", {"connectionId": machine_id})
    check("an sftp session opens from the client", side["status"] == 200, str(side)[:200])
    sid = side["body"]["sftpId"]
    home = side["body"]["home"]
    up = api("PUT", f"/api/sftp/{sid}/upload?dir={home}&name={remote_name}", raw="sent back with Send to\n")
    check("a remote file is prepared", up["status"] == 200, str(up)[:200])

    # The library has to see the new machine: reload, the vault stays open.
    js("location.reload(); 1")
    time.sleep(4)
    # The row's own Files button, which is one of the two ways in.
    js("document.querySelector('[data-testid=lib-files]')?.click(); 1")
    time.sleep(3)
    panes = js("document.querySelectorAll('[data-testid=files-pane]').length")
    check("Files opens this computer and the machine side by side", panes == 2, f"{panes} panes")
    remote_path = js("document.querySelector('[data-testid=files-pane][data-side=remote] [data-testid=files-path]')?.textContent || ''")
    check("the machine's pane lists its home", "riteuser" in remote_path, remote_path)
    local_row = f"[data-testid=files-pane][data-side=local] [data-testid=files-row][data-name='{local_name}']"
    check("this computer's pane shows the file", js(f"!!document.querySelector({json.dumps(local_row)})"))
    return sid, home, local_name, remote_name, local_row


def scenario_files(wid):
    """The files panes (ADR 0034) in the real webview, against the SSH harness.

    Needs `RITE_BENCH_NET=host` and `sh e2e/harness-up.sh`: the machine is riteuser on
    127.0.0.1:2222. A vault, a machine, "Files" from its dashboard, then the two gestures
    that Chromium cannot vouch for here — a drag between panes with the real pointer, and
    "Send to" — each checked on disk or by listing.
    """
    sid, home, local_name, remote_name, local_row = files_setup(wid, "files panes — real webview, real sftp-server")
    shot("files-open")

    # The real pointer drags the local file onto the machine's list.
    # Onto a file's row, not the empty space below the rows: a full folder has none.
    # A full folder: the drop crosses rows and lands on one, never on empty space. WebKit
    # fires only dragenter on each new row, so this is what proves dragenter accepts it.
    crowd = [f"bench-crowd-{i:02d}.txt" for i in range(16)]
    for name in crowd:
        api("POST", f"/api/sftp/{sid}/touch", {"dir": home, "name": name})
    js("document.querySelector('[data-testid=files-pane][data-side=remote] [data-testid=files-refresh]')?.click(); 1")
    time.sleep(1)
    real_drag(wid, local_row, "[data-testid=files-pane][data-side=remote] [data-testid=files-list]")
    time.sleep(1.5)
    listed = api("GET", f"/api/sftp/{sid}/list?path={home}")
    names = [e["name"] for e in listed["body"].get("entries", [])] if isinstance(listed["body"], dict) else []
    check("a real drag copies the file onto the machine", local_name in names, f"{names}")
    status = js("document.querySelector('[data-testid=files-pane][data-side=remote] [data-testid=files-status]')?.dataset.status || ''")
    check("and the pane says it is done", status == "done", status)

    # "Copy to This computer", the one pane across: the remote file comes back here.
    js(f"document.querySelector(\"[data-testid=files-pane][data-side=remote] [data-testid=files-row][data-name='{remote_name}']\")?.click(); 1")
    time.sleep(0.4)
    js("document.querySelector('[data-testid=files-pane][data-side=remote] [data-testid=files-send-to]')?.click(); 1")
    time.sleep(2)
    got = open(f"/bench/{remote_name}").read() if os.path.exists(f"/bench/{remote_name}") else None
    check("Send to writes it on this computer", got == "sent back with Send to\n", repr(got))
    shot("files")

    # Shift held through the drag: a move — on the machine, and gone from this computer.
    moved_name = f"bench-move-{int(time.time())}.txt"
    with open(f"/bench/{moved_name}", "w") as f:
        f.write("moved with shift\n")
    js("document.querySelector('[data-testid=files-pane][data-side=local] [data-testid=files-refresh]')?.click(); 1")
    time.sleep(1)
    real_drag(wid, f"[data-testid=files-pane][data-side=local] [data-testid=files-row][data-name='{moved_name}']",
              "[data-testid=files-pane][data-side=remote] [data-testid=files-list]", shift=True)
    time.sleep(2)
    listed = api("GET", f"/api/sftp/{sid}/list?path={home}")
    names = [e["name"] for e in listed["body"].get("entries", [])] if isinstance(listed["body"], dict) else []
    check("a drag with Shift moves the file onto the machine", moved_name in names, f"{names}")
    check("and it is gone from this computer", not os.path.exists(f"/bench/{moved_name}"))

    for name in (local_name, remote_name, moved_name, *crowd):
        api("POST", f"/api/sftp/{sid}/delete", {"path": f"{home}/{name}"})
    api("DELETE", f"/api/sftp/{sid}")


DRAG_SOURCE = r"""
import sys, gi
gi.require_version("Gtk", "3.0")
from gi.repository import Gtk, Gdk
path = sys.argv[1]
win = Gtk.Window(title="rite-drag-source")
win.set_default_size(180, 80)
win.move(1210, 20)
box = Gtk.EventBox()
box.add(Gtk.Label(label="drag me"))
win.add(box)
box.drag_source_set(Gdk.ModifierType.BUTTON1_MASK, [], Gdk.DragAction.COPY)
box.drag_source_add_uri_targets()
box.connect("drag-data-get", lambda w, ctx, data, info, t: data.set_uris(["file://" + path]))
win.connect("destroy", Gtk.main_quit)
win.show_all()
Gtk.main()
"""


def scenario_osdrop(wid):
    """A file dropped from outside Rite onto a machine's pane, the way Dolphin drops one.

    Needs the dnd image (`Containerfile.dnd`) for python3-gi, `RITE_BENCH_NET=host` and
    the harness. A small GTK window offers the file as text/uri-list; the real pointer
    drags it onto the machine's list. The shell takes the drop (wry's native handler) and
    hands the page the paths; the pane under the pointer starts a transfer from this computer
    into the directory it shows. WebKitGTK's own `drop` never reaches the page here.
    """
    sid, home, _local, remote_name, _row = files_setup(wid, "a drop from outside Rite")
    stamp = str(int(time.time()))
    name = f"os-drop-{stamp}.txt"
    with open(f"/tmp/{name}", "w") as f:
        f.write("dropped from a file manager\n")
    with open("/tmp/drag_source.py", "w") as f:
        f.write(DRAG_SOURCE)
    src = subprocess.Popen(["python3", "/tmp/drag_source.py", f"/tmp/{name}"],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(2)
    try:
        found = x("xdotool", "search", "--name", "rite-drag-source").split()
        check("the drag source is on screen", bool(found))
        if not found:
            return
        geo = x("xdotool", "getwindowgeometry", "--shell", found[0])
        g = dict(l.split("=", 1) for l in geo.splitlines() if "=" in l)
        sx, sy = int(g["X"]) + int(g["WIDTH"]) // 2, int(g["Y"]) + int(g["HEIGHT"]) // 2
        dst = js("(() => { const e = document.querySelector('[data-testid=files-pane][data-side=remote] [data-testid=files-list]');"
                 " if (!e) return null; const b = e.getBoundingClientRect();"
                 " return {x: Math.round(b.left + b.width/2), y: Math.round(b.top + b.height/2)}; })()")
        rg = dict(l.split("=", 1) for l in x("xdotool", "getwindowgeometry", "--shell", wid).splitlines() if "=" in l)
        dx, dy = int(rg["X"]) + dst["x"], int(rg["Y"]) + dst["y"]
        subprocess.run(["xdotool", "mousemove", str(sx), str(sy)], check=False)
        subprocess.run(["xdotool", "mousedown", "1"], check=False)
        time.sleep(0.3)
        for i in range(1, 31):
            subprocess.run(["xdotool", "mousemove", str(sx + (dx - sx) * i // 30), str(sy + (dy - sy) * i // 30)], check=False)
            time.sleep(0.05)
        # Hover over the target, the way a hand settles before letting go: XDND sends a
        # position per motion, and the page answers each with dragover.
        for k in range(8):
            subprocess.run(["xdotool", "mousemove", str(dx + (k % 2) * 4), str(dy + (k % 3))], check=False)
            time.sleep(0.12)
        subprocess.run(["xdotool", "mouseup", "1"], check=False)
        time.sleep(4)
        listed = api("GET", f"/api/sftp/{sid}/list?path={home}")
        names = [e["name"] for e in listed["body"].get("entries", [])] if isinstance(listed["body"], dict) else []
        check("a file dropped from outside lands on the machine", name in names, f"{names}")
        shot("osdrop")
    finally:
        src.kill()
        for leftover in (name, remote_name):
            api("POST", f"/api/sftp/{sid}/delete", {"path": f"{home}/{leftover}"})


def scenario_unlock(wid):
    """Open a vault made beforehand (`RITE_BENCH_SEED_DATA`) and unlock it with its password."""
    print("\nunlock a vault made beforehand")
    text = lambda: js("document.body.innerText.slice(0, 600)")
    print("BEFORE:", text())
    shot("unlock-before")
    click_text("Unlock vault")
    time.sleep(1.5)
    js("(() => { const i = document.querySelector('#password'); if (!i) return;"
       " Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'Rite-Test-Window-1!');"
       " i.dispatchEvent(new Event('input', { bubbles: true })); })()")
    time.sleep(0.5)
    js("document.querySelector('form button[type=submit]')?.click(); 1")
    time.sleep(3)
    print("AFTER:", text())
    shot("unlock-after")
    check("the machines are listed", js("document.body.innerText.includes('harness')"))


def real_click(wid, selector):
    """Click the middle of `selector` with the real pointer, and say what the page had
    under that point just before: the element a person's click would land on."""
    at = js(
        "(() => { const e = document.querySelector(" + json.dumps(selector) + "); if (!e) return null;"
        " const b = e.getBoundingClientRect(); const x = b.left + b.width/2, y = b.top + b.height/2;"
        " const t = document.elementFromPoint(x, y);"
        " return {x: Math.round(x), y: Math.round(y), hit: !!t && (t === e || e.contains(t)),"
        " top: t ? (t.tagName + '.' + (t.className || '')).slice(0, 120) : null}; })()"
    )
    if not at:
        return None
    geo = x("xdotool", "getwindowgeometry", "--shell", wid)
    org = dict(l.split("=", 1) for l in geo.splitlines() if "=" in l)
    subprocess.run(["xdotool", "mousemove", str(int(org["X"]) + at["x"]), str(int(org["Y"]) + at["y"])], check=False)
    time.sleep(0.2)
    subprocess.run(["xdotool", "click", "1"], check=False)
    time.sleep(0.8)
    return at


def scenario_editmodal(wid):
    """The machine editor and Quick SSH, opened and closed with the real pointer, while the
    dashboard probes a host whose key is not trusted yet."""
    print("\nedit a machine, then quick ssh, in webkitgtk")
    focus(wid)
    check("a vault is created", create_local_vault())
    col = api("POST", "/api/local/collections", {"name": "bench-edit"})
    api("POST", f"/api/local/collections/{col['body']['id']}/machines", {
        "name": "harness", "protocol": "ssh", "hostname": "127.0.0.1", "port": 2222,
        "username": "riteuser", "authMethod": {"type": "password", "password": "ritepass123"},
        "color": None, "icon": None, "folder": None, "notes": None,
        "sshKeepAliveOverride": None, "sshKeepAliveInterval": None, "preconnect": None,
        "jump": None, "forwards": [], "hc": None,
    })
    js("location.reload(); 1")
    time.sleep(4)
    # Short enough that the editor has to scroll to reach its buttons.
    resize(wid, 1200, int(os.environ.get("RITE_BENCH_HEIGHT", "600")))
    time.sleep(1)
    for _ in range(int(os.environ.get("RITE_BENCH_ROUNDS", "2"))):
        js("(() => { const r = Array.from(document.querySelectorAll('.m-tnode.leaf'))"
           ".find(n => n.textContent.includes('harness')); if (!r) return false;"
           " r.dispatchEvent(new MouseEvent('mouseover', {bubbles: true}));"
           " const b = Array.from(r.querySelectorAll('button')).find(b => b.getAttribute('aria-label') === 'Edit' || b.title === 'Edit');"
           " if (!b) return false; b.click(); return true; })()")
        time.sleep(1.5)
        shot("edit-open")
        check("the editor opens", js("document.body.innerText.includes('Edit Connection')"))
        time.sleep(float(os.environ.get("RITE_BENCH_WAIT", "35")))
        # Down to the buttons with the real wheel, over the dialog, as a person does.
        js("(() => { const m = document.querySelector('.m-modal'); if (m) m.setAttribute('data-bench', 'modal'); })()")
        geo = x("xdotool", "getwindowgeometry", "--shell", wid)
        org = dict(l.split("=", 1) for l in geo.splitlines() if "=" in l)
        mid = js("(() => { const b = document.querySelector('[data-bench=modal]').getBoundingClientRect();"
                 " return {x: Math.round(b.left + b.width/2), y: Math.round(b.top + b.height/2)}; })()")
        subprocess.run(["xdotool", "mousemove", str(int(org["X"]) + mid["x"]), str(int(org["Y"]) + mid["y"])], check=False)
        for _ in range(12):
            subprocess.run(["xdotool", "click", "5"], check=False)
            time.sleep(0.08)
        time.sleep(0.8)
        print("  scrolled:", js("document.querySelector('[data-bench=modal]').scrollTop"))
        shot("edit-scrolled")
        js("(() => { const b = Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Cancel'); if (b) { b.setAttribute('data-bench', 'cancel'); } })()")
        time.sleep(0.5)
        at = real_click(wid, "[data-bench=cancel]")
        print("  under Cancel:", at)
        shot("edit-after-cancel")
        check("Cancel closes the editor", not js("document.body.innerText.includes('Edit Connection')"),
              str(at))
    # From the machine's dashboard, as a person does: its cards probe the host and fail
    # on the untrusted key, then its own Edit button.
    js("(() => { const r = Array.from(document.querySelectorAll('.m-tnode.leaf'))"
       ".find(n => n.textContent.includes('harness')); r?.querySelector('.m-nm')?.click(); })()")
    time.sleep(4)
    shot("dash-open")
    js("(() => { const b = Array.from(document.querySelectorAll('main button, button'))"
       ".filter(b => b.textContent.trim() === 'Edit' && b.offsetParent).pop();"
       " if (b) b.setAttribute('data-bench', 'dashedit'); })()")
    at = real_click(wid, "[data-bench=dashedit]")
    print("  under the dashboard's Edit:", at)
    time.sleep(1.5)
    shot("dash-edit-open")
    check("the dashboard's Edit opens the editor", js("document.body.innerText.includes('Edit Connection')"), str(at))
    time.sleep(float(os.environ.get("RITE_BENCH_WAIT", "35")))
    js("(() => { const b = Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Cancel'); if (b) { b.setAttribute('data-bench', 'dcancel'); b.scrollIntoView({block: 'center'}); } })()")
    time.sleep(0.5)
    at = real_click(wid, "[data-bench=dcancel]")
    print("  under Cancel, from the dashboard:", at)
    shot("dash-edit-after-cancel")
    check("Cancel closes the editor opened from the dashboard",
          not js("document.body.innerText.includes('Edit Connection')"), str(at))
    click_text("Quick SSH")
    time.sleep(1.5)
    shot("quick-open")
    js("(() => { const b = Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Cancel'); if (b) b.setAttribute('data-bench', 'qcancel'); })()")
    at = real_click(wid, "[data-bench=qcancel]")
    print("  under Quick SSH Cancel:", at)
    shot("quick-after-cancel")
    check("Cancel closes Quick SSH", not js("!!document.querySelector('[data-bench=qcancel]')"), str(at))


def _proc_tree_cpu(root):
    """CPU seconds (user + system) of `root` and every process under it."""
    tick = os.sysconf("SC_CLK_TCK")
    kids, total = {}, 0
    stats = {}
    for pid in filter(str.isdigit, os.listdir("/proc")):
        try:
            with open(f"/proc/{pid}/stat") as f:
                fields = f.read().rsplit(")", 1)[1].split()
            stats[int(pid)] = fields
            kids.setdefault(int(fields[1]), []).append(int(pid))
        except Exception:
            continue
    todo = [root]
    while todo:
        pid = todo.pop()
        if pid in stats:
            total += int(stats[pid][11]) + int(stats[pid][12])
        todo.extend(kids.get(pid, []))
    return total / tick


def _web_process_env():
    """WEBKIT_DISABLE_DMABUF_RENDERER as WebKit's web process inherited it, or None."""
    for pid in filter(str.isdigit, os.listdir("/proc")):
        try:
            with open(f"/proc/{pid}/comm") as f:
                if not f.read().startswith("WebKitWebProces"):
                    continue
            with open(f"/proc/{pid}/environ", "rb") as f:
                for kv in f.read().split(b"\0"):
                    if kv.startswith(b"WEBKIT_DISABLE_DMABUF_RENDERER="):
                        return kv.split(b"=", 1)[1].decode()
            return None
        except Exception:
            continue
    return None


def scenario_render(wid):
    """Compatible rendering: the variable reaches WebKit, and what heavy output costs.

    RITE_BENCH_COMPAT=1 (run.sh) switches the setting on before launch. Run once with and
    once without and compare the timings; Xvfb has no GPU, so DMA-BUF may not be in use
    either way here, and a difference that does not show is reported as such.
    """
    sys.stdout.reconfigure(line_buffering=True)
    want = bool(os.environ.get("RITE_BENCH_COMPAT"))
    print(f"\ncompatible rendering ({'on' if want else 'off'})")
    state = js("JSON.stringify(window.__RITE_RENDERING__ ?? null)")
    check("the page is told the state", json.loads(state) == {"active": want, "fromEnv": False},
          state)
    with open(LOG, errors="replace") as f:
        logged = "compatible rendering: WEBKIT_DISABLE_DMABUF_RENDERER=1" in f.read()
    check("the shell logs what it set", logged == want)
    env = _web_process_env()
    check("the web process environment matches", (env == "1") == want, f"value={env!r}")
    check("a local terminal opens", open_terminal())
    rite = int(x("pgrep", "-x", "rite").split()[0])
    reps = int(os.environ.get("RITE_BENCH_REPS") or "3")
    for label, cmd in [("yes | head -n 2000000", "yes | head -n 2000000"),
                       ("seq 1 1000000", "seq 1 1000000")]:
        times, cpus = [], []
        for rep in range(reps):
            # Typed only once the previous run has drawn its prompt, into the terminal's
            # own textarea: keys sent while xterm is still draining a flood go missing.
            settle = time.time()
            while time.time() - settle < 60:
                rows = [r for r in (screen_text() or []) if r.strip()]
                if rows and rows[-1].rstrip().endswith(("#", "$")):
                    break
                time.sleep(0.3)
            time.sleep(1)
            js("document.querySelector('.xterm-helper-textarea')?.focus(); 1")
            type_text("clear", delay=10)
            press("Return")
            cpu0, t0 = _proc_tree_cpu(rite), time.time()
            type_text(f"{cmd}; echo RENDER-$((40+{rep}))DONE", delay=5)
            press("Return")
            needle = f"RENDER-{40 + rep}DONE"
            done = False
            seen = []
            while time.time() - t0 < 120:
                seen = screen_text() or []
                if any(line.strip() == needle for line in seen):
                    done = True
                    break
                time.sleep(0.1)
            if not done:
                print(f"  last rows: {seen[-3:]!r}", flush=True)
            times.append(time.time() - t0)
            cpus.append(_proc_tree_cpu(rite) - cpu0)
            check(f"{label} #{rep + 1} finishes", done)
        print(f"  {label}: wall {[round(t, 2) for t in times]} s,"
              f" cpu(rite tree) {[round(c, 2) for c in cpus]} s")


SCENARIOS = {
    "render": scenario_render,
    "editmodal": scenario_editmodal,
    "chords": scenario_chords,
    "files": scenario_files,
    "osdrop": scenario_osdrop,
    "unlock": scenario_unlock,
    "design": scenario_design,
    "probe": scenario_probe,
    "size": scenario_size,
    "accents": scenario_accents,
    "clean": scenario_clean,
    "tab": scenario_tab,
    "picker": scenario_picker,
    "second": scenario_second,
    "clipboard": scenario_clipboard,
    "rightpaste": scenario_rightpaste,
    "rightcopy": scenario_rightcopy,
    "agents": scenario_agents,
    "agentload": scenario_agentload,
}


# ── entry ────────────────────────────────────────────────────────────────────────
def main():
    wanted = sys.argv[1:] or ["probe"]
    threading.Thread(target=serve, daemon=True).start()

    subprocess.Popen(
        ["Xvfb", DISPLAY, "-screen", "0", "1400x900x24"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    time.sleep(2)
    os.environ["DISPLAY"] = DISPLAY

    rite = subprocess.Popen(
        [RITE], stdout=open(LOG, "w"), stderr=subprocess.STDOUT,
    )
    wid = window_id()
    print(f"window {wid}")
    resize(wid, 1200, 800)
    focus(wid)

    if not _hello.wait(30):
        print("  FAIL  the page agent never reported in")
        FAILED.append("agent")
    else:
        print("agent connected")

    try:
        for name in wanted:
            SCENARIOS[name](wid)
    finally:
        shot("final")
        rite.send_signal(signal.SIGTERM)
        time.sleep(1)
        rite.kill()

    print()
    if FAILED:
        print(f"❌ {len(FAILED)} failed: {', '.join(FAILED)}")
    else:
        print("✅ all checks passed")
    return 1 if FAILED else 0


if __name__ == "__main__":
    sys.exit(main())
