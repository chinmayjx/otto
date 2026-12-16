// Keys and the pointer as VNC messages, for what the device types and clicks itself: a Mac's lock screen (unlock.ts),
// and `otto desktop` on a Mac where an app has no elements to act on (control-mac.ts).
export const KEY = { shift: 0xffe1, enter: 0xff0d, backspace: 0xff08 };

// macOS Screen Sharing's reading of the modifiers: Alt is Command, Meta is Option
const MODS: Record<string, number> = { cmd: 0xffe9, alt: 0xffe7, option: 0xffe7, ctrl: 0xffe3, shift: KEY.shift };
const NAMED: Record<string, number> = {
  enter: KEY.enter, return: KEY.enter, tab: 0xff09, space: 0x20, backspace: KEY.backspace, delete: 0xffff, escape: 0xff1b, esc: 0xff1b,
  left: 0xff51, up: 0xff52, right: 0xff53, down: 0xff54, home: 0xff50, end: 0xff57, pageup: 0xff55, pagedown: 0xff56,
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i + 1}`, 0xffbe + i])),
};

/** X11 keysym for a character: Latin-1 as itself, the rest as Unicode keysyms (what noVNC sends for them). */
export function keysym(ch: string): number {
  const cp = ch.codePointAt(0)!;
  return cp < 0x100 ? cp : 0x01000000 + cp;
}

export function keyEvent(sym: number, down: boolean): Buffer {
  const m = Buffer.alloc(8);
  m[0] = 4;
  m[1] = down ? 1 : 0;
  m.writeUInt32BE(sym, 4);
  return m;
}

export const tap = (sym: number) => [keyEvent(sym, true), keyEvent(sym, false)];

/** Text as keys; a new line in it is Shift+Enter, as a chat box sends at a plain Enter. */
export function typed(text: string): Buffer[] {
  return [...text].flatMap(ch => (ch === '\n' ? [keyEvent(KEY.shift, true), ...tap(KEY.enter), keyEvent(KEY.shift, false)] : tap(keysym(ch))));
}

/** "cmd+shift+p": its modifiers held around the key. */
export function combo(keys: string): Buffer[] {
  const parts = keys.toLowerCase().split('+'), key = parts.pop()!;
  const mods = parts.map(m => {
    if (!MODS[m]) throw Object.assign(new Error(`no modifier "${m}": cmd, shift, alt, ctrl`), { status: 400 });
    return MODS[m];
  });
  const sym = NAMED[key] ?? ([...key].length === 1 ? keysym(key) : 0);
  if (!sym) throw Object.assign(new Error(`no key "${keys}": a character, or ${Object.keys(NAMED).join(', ')}, with cmd+ shift+ alt+ ctrl+`), { status: 400 });
  return [...mods.map(m => keyEvent(m, true)), ...tap(sym), ...mods.reverse().map(m => keyEvent(m, false))];
}

/** The pointer at a place in the framebuffer; buttons: 1 left, 4 right. */
export function pointerEvent(buttons: number, x: number, y: number): Buffer {
  const m = Buffer.alloc(6);
  m[0] = 5;
  m[1] = buttons;
  m.writeUInt16BE(x, 2);
  m.writeUInt16BE(y, 4);
  return m;
}
