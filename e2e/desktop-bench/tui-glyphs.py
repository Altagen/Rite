#!/usr/bin/env python3
"""
What Claude Code draws while it answers, without asking it anything.

    python3 tui-glyphs.py <phase>      spinner | tools | frame | region | overwrite

The remnants are reported "mostly inside Claude's TUI", and the probe can drive that TUI
up to its input box but not through an answer without sending a prompt. An answer is
where it draws its most demanding output, so this replays the shapes of it:

  spinner    one line rewritten in place forty times — `\\r`, erase-line, a cycling glyph
             (· ✢ ✳ ✶ ✻ ✽) and a counter — then replaced by a narrower `⏺` line.
  tools      `⏺ Tool(...)` / `  ⎿  result` pairs, then the cursor climbs back over them
             and rewrites each shorter, erasing the tail with `\\e[K`.
  frame      Ink's way: a frame of N lines redrawn by climbing N lines and erasing each,
             the frame growing and shrinking between redraws — the redraw a newline in an
             empty input box triggers.
  region     a scroll region (DECSTBM) scrolled thirty lines, then reset.
  overwrite  rows of glyphs wider than a cell (on a machine without a font that has them
             at cell width, ✻ and ⎿ come from a fallback font and overflow), then the same
             cells rewritten one by one in ASCII with absolute positioning, no erase.

Each phase leaves its last frame on screen: the probe judges that frame.
"""
import sys
import time

ESC = "\x1b"
SPIN = "·✢✳✶✻✽"
W = sys.stdout.write


def flush(pause=0.0):
    sys.stdout.flush()
    if pause:
        time.sleep(pause)


def spinner():
    W("\n")
    for i in range(40):
        g = SPIN[i % len(SPIN)]
        W(f"\r{ESC}[2K{ESC}[38;5;174m{g}{ESC}[0m Thinking… ({i // 8}s · ↓ {i * 13} tokens · esc to interrupt)")
        flush(0.05)
    W(f"\r{ESC}[2K⏺ Here is the answer.\n")
    flush()


def tools():
    W("\n")
    for i in range(8):
        W(f"⏺ Read(apps/desktop/src/utils/terminalPool{i}.ts)\n")
        W(f"  ⎿  Read {120 + i} lines (ctrl+o to expand)\n")
    flush(0.2)
    W(f"{ESC}[16A")
    for i in range(8):
        W(f"\r⏺ Read(p{i}.ts){ESC}[K\n")
        W(f"\r  ⎿  ok{ESC}[K\n")
        flush(0.03)
    flush()


def frame():
    def draw(lines, prev):
        if prev:
            W(f"{ESC}[{prev}A")
        for line in lines:
            W(f"\r{ESC}[2K{line}\n")
        for _ in range(max(0, prev - len(lines))):
            W(f"\r{ESC}[2K\n")
        if prev > len(lines):
            W(f"{ESC}[{prev - len(lines)}A")
        flush(0.06)
        return len(lines)

    rule = "─" * 60
    prev = 0
    W("\n")
    for step in list(range(1, 9)) + list(range(8, 0, -1)) + [5, 1, 6, 2]:
        body = [f"❯ {'' if k else 'une ligne'}" for k in range(step)]
        lines = [f"✻ Pondering… ({step}s)", rule, *body, rule, "  ⏵⏵ auto mode on (shift+tab to cycle)"]
        prev = draw(lines, prev)
    flush()


def region():
    W(f"{ESC}[2J{ESC}[H")
    for r in range(1, 6):
        W(f"{ESC}[{r};1H⏺ header {r}")
    W(f"{ESC}[6;18r{ESC}[18;1H")
    for i in range(30):
        W(f"\n  ⎿  scrolled {i} ✻ {'x' * (i % 17)}")
        flush(0.02)
    W(f"{ESC}[r{ESC}[20;1H")
    flush()


def overwrite():
    W(f"{ESC}[2J{ESC}[H")
    for r in range(2, 12):
        W(f"{ESC}[{r};1H" + "✻⎿✶⎿" * 12)
    flush(0.2)
    for r in range(2, 12):
        for c in range(1, 49):
            W(f"{ESC}[{r};{c}H{chr(97 + (r + c) % 26)}")
        flush(0.01)
    W(f"{ESC}[13;1H")
    flush()


if __name__ == "__main__":
    {"spinner": spinner, "tools": tools, "frame": frame, "region": region,
     "overwrite": overwrite}[sys.argv[1]]()
