// `otto desktop …`: a machine's windows read and used as the phone is (otto phone …), here or on another machine
// (--device), through its otto-device (box/device/src/control.ts has the requests).
import { type Config, desktopControl, desktopScreenshot, OttoError, saveShot } from './lib.js';

type Out = (s: string) => void;
type Args = { _: string[]; [k: string]: any };

const num = (v: any) => (v === undefined ? undefined : Number(v));
const isRef = (s: string | undefined) => /^e\d+$/.test(s ?? '');
const isNum = (s: string | undefined) => /^-?\d+(\.\d+)?$/.test(s ?? '');
const DIRS = ['up', 'down', 'left', 'right'];

/** The request for a command line. */
export function desktopRequest(op: string | undefined, a: Args): Record<string, unknown> {
  const where = { app: a.app, window: a.window };
  const need = <T>(v: T | undefined, what: string): T => {
    if (v === undefined || v === '') throw new OttoError(`missing ${what} (see otto help)`);
    return v;
  };
  const said = () => ({ text: need(a.text, 'a ref (from otto desktop ui), or --text'), index: num(a.index), ...where });
  const point = () => ({ x: num(a._[0]), y: num(a._[1]), app: a.app });
  const atPoint = isNum(a._[0]) && isNum(a._[1]);
  const notRef = () => new OttoError(`"${a._[0]}" is not a ref (e12, from otto desktop ui); by what it says: --text "${a._[0]}"`);
  switch (op) {
    case 'windows': return { op };
    case 'ui': return { op, ...where, menu: a.menu, all: a.all, depth: num(a.depth) };
    case 'screenshot': return { op, ...where, full: a.full };
    case 'click': {
      if (atPoint) return { op, ...point(), right: a.right, double: a.double };
      if (a._[0] !== undefined && !isRef(a._[0])) throw notRef();
      return { op, ...(a._[0] ? { ref: a._[0] } : said()), right: a.right, double: a.double };
    }
    case 'scroll': {
      const rest = a._.slice(atPoint ? 2 : isRef(a._[0]) ? 1 : 0), dir = rest[0];
      if (dir !== undefined && !DIRS.includes(dir)) throw atPoint || isRef(a._[0]) ? new OttoError(`which way: ${DIRS.join(', ')}`) : notRef();
      if (atPoint) need(dir, `which way: ${DIRS.join(', ')}`);
      return { op, ...(atPoint ? point() : isRef(a._[0]) ? { ref: a._[0] } : dir && a.text === undefined ? where : said()), dir, n: num(rest[1]) };
    }
    case 'type': {
      const first = a._[0], ref = isRef(first) ? first : undefined;
      if (!ref && first !== '-' && a.text === undefined) throw new OttoError('where: otto desktop type <ref> "text", --text T "text", or - "text" for what has the focus');
      const words = ref || first === '-' ? a._.slice(1) : a._;
      if (!words.length) need(undefined, 'the text');
      return { op, value: words.join(' '), append: a.append, submit: a.submit, ...(ref ? { ref } : first === '-' ? where : said()) };
    }
    case 'key': return { op, key: need(a._[0], 'a key'), ...where };
    case 'focus': {
      if (isRef(a._[0])) return { op, ref: a._[0] };
      if (a.text !== undefined) return { op, ...said() };
      const window = a._.join(' ') || a.window;
      if (!window) need(a.app, 'a ref, a window (w123, or its title) or --app');
      return { op, window, app: a.app };
    }
    case 'close': return { op, window: need(a._.join(' ') || a.window, 'a window (w123, or its title)'), app: a.app };
  }
  throw new OttoError(`unknown command: otto desktop ${op ?? ''} (see otto help)`);
}

export async function desktop(config: Config, op: string | undefined, a: Args, out: Out) {
  if (op === 'screenshot' && !a.device && !a.app && !a.window && process.platform !== 'darwin') {
    return out(saveShot(config, 'desktop', await desktopScreenshot(config), 'png'));
  }
  const r = await desktopControl(config, a.device, desktopRequest(op, a));
  out(r.png ? `${saveShot(config, 'desktop', Buffer.from(r.png, 'base64'), 'png')}\n${r.text}` : r.text);
}
