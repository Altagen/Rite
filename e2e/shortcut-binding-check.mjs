/**
 * The keyboard engine's matching rules, and the defaults they have to satisfy.
 *
 * Loads apps/desktop/src/shortcuts/{binding,commands}.ts directly: Node strips the
 * types and neither module imports anything at runtime, so this tests the shipped
 * engine rather than a copy of it.
 *
 * Every check below is a defect this app has shipped or was about to:
 *
 *   * `Ctrl+F` accepted Cmd and `Ctrl+W` did not, so `Cmd+W` closed nothing on a
 *     Mac — four shortcuts written inline in two files with nothing comparing them;
 *   * splitting vertically was bound to `Ctrl+Shift+V`, which is **paste** in
 *     gnome-terminal, konsole and xfce4-terminal;
 *   * a binding that ignores the modifiers it does not ask for fires a command the
 *     user remapped away.
 *
 * Run: node e2e/shortcut-binding-check.mjs
 */
import assert from 'node:assert/strict';
import {
  parseBinding,
  formatBinding,
  displayBinding,
  matchesBinding,
  findConflicts,
  bindingFromEvent,
} from '../apps/desktop/src/shortcuts/binding.ts';
import {
  SHORTCUT_COMMANDS,
  COMMAND_IDS,
  RESERVED_BINDINGS,
  isReservedText,
} from '../apps/desktop/src/shortcuts/commands.ts';

/** The defaults, parsed. The app builds these in `store.ts`, which imports zustand
 *  and so cannot be loaded here; what matters is that the table and the parser agree,
 *  and both of those are the shipped files. */
/** Only the commands that ship with a chord: the others have nothing to parse. */
const defaultBindings = () =>
  Object.fromEntries(
    SHORTCUT_COMMANDS.filter((c) => c.defaultBinding !== undefined).map((c) => [
      c.id,
      parseBinding(c.defaultBinding),
    ]),
  );

let passed = 0;
const check = (name, fn) => {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`  FAIL  ${name}`);
    console.error(`        ${err.message}`);
    process.exitCode = 1;
  }
};

/** A keyboard event, as the engine sees one. */
const ev = (key, mods = {}) => ({
  key,
  ctrlKey: !!mods.ctrl,
  metaKey: !!mods.meta,
  shiftKey: !!mods.shift,
  altKey: !!mods.alt,
});

const MAC = true;
const PC = false;

console.log('parsing and formatting:');

check('a chord round-trips through parse and format', () => {
  assert.equal(formatBinding(parseBinding('Mod+Shift+H')), 'Mod+Shift+H');
});

check('modifier order and case do not change the chord', () => {
  // Two spellings of one chord must compare equal, or a conflict hides behind
  // whichever order the user happened to type.
  assert.equal(formatBinding(parseBinding('shift+mod+h')), 'Mod+Shift+H');
  assert.equal(formatBinding(parseBinding('MOD+SHIFT+H')), 'Mod+Shift+H');
});

check('nonsense parses to null rather than to half a binding', () => {
  assert.equal(parseBinding(''), null);
  assert.equal(parseBinding('Mod'), null, 'a modifier alone is not a binding');
  assert.equal(parseBinding('Mod+A+B'), null, 'two keys is not a binding');
  assert.equal(parseBinding('+++'), null);
});

check('a bare key parses — the table decides whether to allow it', () => {
  assert.deepEqual(parseBinding('F1'), { mod: false, shift: false, alt: false, key: 'F1' });
});

check('what the user reads says Cmd on a Mac and Ctrl elsewhere', () => {
  const b = parseBinding('Mod+W');
  assert.equal(displayBinding(b, MAC), 'Cmd+W');
  assert.equal(displayBinding(b, PC), 'Ctrl+W');
});

check('an arrow reads as its glyph, and is still stored by its DOM name', () => {
  const b = parseBinding('Mod+Alt+ArrowLeft');
  assert.equal(displayBinding(b, PC), 'Ctrl+Alt+←');
  assert.equal(displayBinding(parseBinding('Mod+Alt+ArrowDown'), MAC), 'Cmd+Alt+↓');
  assert.equal(formatBinding(b), 'Mod+Alt+ArrowLeft');
  // A chord ending in `+` itself is not a glyph case and must survive the split.
  assert.equal(displayBinding(parseBinding('Mod+Shift+?'), PC), 'Ctrl+Shift+?');
});

console.log('\nmatching — where the platform bugs live:');

check('Mod is Ctrl on a PC and Cmd on a Mac', () => {
  const b = parseBinding('Mod+W');
  assert.equal(matchesBinding(ev('w', { ctrl: true }), b, PC), true);
  assert.equal(matchesBinding(ev('w', { meta: true }), b, MAC), true);
});

check('the wrong platform modifier does not fire it', () => {
  // This is the half that was missing: Ctrl+W on a Mac was never Cmd+W, and
  // Cmd+W therefore closed nothing at all.
  const b = parseBinding('Mod+W');
  assert.equal(matchesBinding(ev('w', { ctrl: true }), b, MAC), false);
  assert.equal(matchesBinding(ev('w', { meta: true }), b, PC), false);
});

check('holding both Ctrl and Cmd does not fire a Mod binding', () => {
  // The platform modifier matching is not enough on its own: on a Mac, Cmd+W with
  // Ctrl also held still has metaKey set, so without refusing the *other* modifier
  // the chord fires anyway — and the user who pressed Ctrl+Cmd+W meant something
  // else. This is the case the first guard already passes, so it needs its own.
  const b = parseBinding('Mod+W');
  assert.equal(matchesBinding(ev('w', { meta: true, ctrl: true }), b, MAC), false);
  assert.equal(matchesBinding(ev('w', { ctrl: true, meta: true }), b, PC), false);
});

check('WebKitGTK names Shift+Tab "Unidentified", and Mod+Shift+Tab still fires', () => {
  // GTK sends ISO_Left_Tab, which WebKitGTK reports as key 'Unidentified', code 'Tab'.
  // Chromium says 'Tab', so only the desktop missed it: Ctrl+Shift+Tab did nothing.
  const webkit = { ...ev('Unidentified', { ctrl: true, shift: true }), code: 'Tab' };
  assert.equal(matchesBinding(webkit, parseBinding('Mod+Shift+Tab'), PC), true);
  assert.deepEqual(bindingFromEvent(webkit, PC), parseBinding('Mod+Shift+Tab'));
  // Only Tab is filled in: another unidentified key stays unidentified.
  const other = { ...ev('Unidentified', { ctrl: true }), code: 'KeyQ' };
  assert.equal(matchesBinding(other, parseBinding('Mod+Q'), PC), false);
});

check('the space bar is the key Space, matched and recorded under that name', () => {
  const b = parseBinding('Mod+Shift+Space');
  assert.equal(matchesBinding(ev(' ', { ctrl: true, shift: true }), b, PC), true);
  assert.deepEqual(bindingFromEvent(ev(' ', { ctrl: true, shift: true }), PC), b);
  assert.equal(formatBinding(b), 'Mod+Shift+Space');
  assert.equal(matchesBinding(ev(' ', { ctrl: true }), b, PC), false);
});

check('an extra modifier the binding did not ask for does not fire it', () => {
  // Otherwise Mod+Shift+W still closes a pane after the user remapped Mod+W away.
  const b = parseBinding('Mod+W');
  assert.equal(matchesBinding(ev('w', { ctrl: true, shift: true }), b, PC), false);
  assert.equal(matchesBinding(ev('w', { ctrl: true, alt: true }), b, PC), false);
});

check('a missing modifier does not fire it either', () => {
  const b = parseBinding('Mod+Shift+H');
  assert.equal(matchesBinding(ev('H', { ctrl: true }), b, PC), false);
  assert.equal(matchesBinding(ev('h', {}), b, PC), false);
});

check('the key compares case-insensitively, because Shift changes it', () => {
  // A shifted 'h' arrives as 'H'; a binding written 'Mod+Shift+h' must still fire.
  const b = parseBinding('Mod+Shift+h');
  assert.equal(matchesBinding(ev('H', { ctrl: true, shift: true }), b, PC), true);
  assert.equal(matchesBinding(ev('h', { ctrl: true, shift: true }), b, PC), true);
});

console.log('\nconflicts:');

check('two commands on one chord are reported', () => {
  const clashes = findConflicts({
    a: parseBinding('Mod+W'),
    b: parseBinding('Mod+W'),
    c: parseBinding('Mod+F'),
  });
  assert.deepEqual(clashes, ['Mod+W']);
});

check('the same chord spelled differently still conflicts', () => {
  const clashes = findConflicts({ a: parseBinding('Mod+Shift+H'), b: parseBinding('shift+mod+h') });
  assert.deepEqual(clashes, ['Mod+Shift+H']);
});

check('distinct chords do not conflict', () => {
  assert.deepEqual(findConflicts({ a: parseBinding('Mod+W'), b: parseBinding('Mod+Shift+W') }), []);
});

console.log('\nrecording a binding from a keypress:');

check('a modifier on its own is not a binding', () => {
  for (const key of ['Control', 'Meta', 'Shift', 'Alt']) {
    assert.equal(bindingFromEvent(ev(key, { ctrl: true }), PC), null, key);
  }
});

check('a bare letter is refused — it would swallow typing in every terminal', () => {
  assert.equal(bindingFromEvent(ev('k', {}), PC), null);
  assert.equal(bindingFromEvent(ev('k', { shift: true }), PC), null);
});

check('a chord with the platform modifier is recorded as Mod', () => {
  assert.equal(formatBinding(bindingFromEvent(ev('k', { ctrl: true }), PC)), 'Mod+K');
  assert.equal(formatBinding(bindingFromEvent(ev('k', { meta: true }), MAC)), 'Mod+K');
});

check('Alt alone is enough — it is a modifier, not typing', () => {
  assert.equal(formatBinding(bindingFromEvent(ev('k', { alt: true }), PC)), 'Alt+K');
});

console.log('\nthe shipped defaults:');

check('every default parses', () => {
  for (const command of SHORTCUT_COMMANDS) {
    if (command.defaultBinding === undefined) continue;
    assert.notEqual(
      parseBinding(command.defaultBinding),
      null,
      `${command.id}: ${command.defaultBinding}`,
    );
  }
});

check('no two commands ship on the same chord', () => {
  assert.deepEqual(findConflicts(defaultBindings()), []);
});

check('every default uses Mod, so Cmd works on a Mac for all of them', () => {
  // Not for search alone, which is how it shipped.
  for (const [id, binding] of Object.entries(defaultBindings())) {
    assert.equal(binding.mod, true, `${id} does not use Mod`);
  }
});

check('no default takes a chord the terminal needs', () => {
  // Mod+Shift+V is paste in gnome-terminal, konsole and xfce4-terminal, and the
  // vertical split used to be bound to exactly that.
  for (const [id, binding] of Object.entries(defaultBindings())) {
    assert.equal(
      isReservedText(formatBinding(binding)),
      false,
      `${id} takes ${formatBinding(binding)}`,
    );
  }
});

check('copy and paste are reserved on every platform', () => {
  assert.deepEqual(RESERVED_BINDINGS, ['Mod+Shift+C', 'Mod+Shift+V']);
  for (const chord of RESERVED_BINDINGS) {
    assert.equal(isReservedText(chord, false), true, `${chord} on Ctrl`);
    assert.equal(isReservedText(chord, true), true, `${chord} on a Mac`);
  }
});

/* The space rule, and the reason it is a space. `bind -P` in bash reports a readline
   binding for Ctrl+ a b d e f g h i j k l m n o p q r s t u v w x y — every letter but c
   and z, which are the tty driver's own (SIGINT, SIGTSTP). So where Mod is Ctrl there is
   no bare Mod+letter left to take, and three shipped defaults had taken three of them:
   `Mod+W` over unix-word-rubout, `Mod+F` over forward-char, `Mod+K` over kill-line. */
check("where Mod is Ctrl, no bare Mod+letter is the app's to take", () => {
  for (const letter of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    assert.equal(
      isReservedText(`Mod+${letter}`, false),
      true,
      `Mod+${letter} is the shell's where Mod is Ctrl`,
    );
  }
});

check('on a Mac the same chords are free, because Cmd is not Ctrl', () => {
  // readline never sees Cmd, so Cmd+K is a good chord there and forbidding it would cost
  // the platform its conventions for nothing.
  for (const letter of 'KWF') {
    assert.equal(isReservedText(`Mod+${letter}`, true), false, `Mod+${letter} on a Mac`);
  }
});

check('the Mod+Shift space stays available, which is where the defaults live', () => {
  for (const chord of ['Mod+Shift+W', 'Mod+Shift+F', 'Mod+Shift+Space', 'Mod+Shift+D']) {
    assert.equal(isReservedText(chord, false), false, `${chord} must remain assignable`);
  }
});

check('a browser chord parses, is not reserved, and clashes with no other default there', () => {
  const browser = SHORTCUT_COMMANDS.filter((c) => typeof c.browserBinding === 'string');
  assert.ok(browser.length > 0, 'no command carries a browser chord, so this checks nothing');
  // What a browser tab binds: the browser chord, else the desktop's, and nothing for a null.
  const inBrowser = (c) => (c.browserBinding === undefined ? c.defaultBinding : c.browserBinding);
  const table = Object.fromEntries(
    SHORTCUT_COMMANDS.filter((c) => typeof inBrowser(c) === 'string').map((c) => [
      c.id,
      parseBinding(inBrowser(c)),
    ]),
  );
  for (const c of browser) {
    assert.ok(table[c.id], `${c.id}: ${c.browserBinding} does not parse`);
    assert.equal(isReservedText(c.browserBinding, false), false, `${c.browserBinding} is reserved`);
    // The reason it exists: the browser keeps Ctrl+Tab, so the browser chord must not be one.
    assert.notEqual(table[c.id].key.toLowerCase(), 'tab', `${c.id} still needs Tab in a browser`);
  }
  assert.deepEqual(findConflicts(table), []);
});

check('a chord the browser keeps for itself ships no browser chord, only the desktop one', () => {
  // Named, so taking one more chord away from the web build is a decision written here.
  const kept = SHORTCUT_COMMANDS.filter((c) => c.browserBinding === null);
  assert.deepEqual(
    kept.map((c) => [c.id, c.defaultBinding]),
    [['pane.reopen', 'Mod+Shift+T']],
  );
  for (const c of kept) assert.ok(parseBinding(c.defaultBinding), `${c.id}: desktop chord parses`);
});

console.log(`\n${passed} checks passed`);

console.log('\na command that ships without a chord:');

check('the table carries one, so the optional field is exercised', () => {
  // Machinery nothing uses is machinery nobody maintains. `settings.open` is the first
  // command worth finding and not worth one of the few good chords, and it is what keeps
  // the chord-less path honest.
  const chordless = SHORTCUT_COMMANDS.filter((c) => c.defaultBinding === undefined);
  assert.ok(chordless.length >= 1, 'no command ships without a chord');
  // Named rather than counted, so adding one is a decision somebody writes down here:
  // a chord-less command is reachable only from the palette, and shipping one by accident
  // means shipping something nobody can find.
  assert.deepEqual(
    chordless.map((c) => c.id),
    [
      'pane.swapLeft',
      'pane.swapRight',
      'pane.swapUp',
      'pane.swapDown',
      'settings.open',
      'terminal.broadcast',
      'files.open',
      // Both found in the palette and the Layouts menu; Mod+Shift+P, the launcher's obvious
      // chord, is one some keyboards drop Shift on.
      'layouts.launch',
      'layouts.saveCurrent',
    ],
  );
});

check('it is still a command, so a chord can be assigned to it later', () => {
  // `COMMAND_IDS` is what the override gate reads. It used to read the DEFAULTS table,
  // which would have dropped an override for a chord-less command silently — and that is
  // precisely the command someone is most likely to want a chord for. The gate itself
  // lives in `store.ts`, which imports zustand and cannot be loaded here; what this holds
  // is that the list it reads contains every command and not only the bound ones.
  assert.ok(COMMAND_IDS.includes('settings.open'));
  assert.deepEqual(
    COMMAND_IDS,
    SHORTCUT_COMMANDS.map((c) => c.id),
  );
  assert.ok(COMMAND_IDS.length > Object.keys(defaultBindings()).length);
});
