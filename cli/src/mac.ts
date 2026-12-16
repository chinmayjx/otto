// `otto mac …`: a Mac's windows read and used as the phone is (otto phone …), here or on another machine (--device),
// through that Mac's otto-device (box/device/src/mac.ts). Always through it, on this Mac too: it's Otto.app that macOS
// lets see and control the screen, not whatever runs this CLI.
import { type Config, OttoError, relay, saveShot } from './lib.js';

type Out = (s: string) => void;
type Args = { _: string[]; [k: string]: any };

const num = (v: any) => (v === undefined ? undefined : Number(v));
const isRef = (s: string | undefined) => /^e\d+$/.test(s ?? '');

/** The request for a command line, as POST /mac takes it. */
export function macRequest(cmd: string | undefined, a: Args): Record<string, unknown> {
  const where = { app: a.app, window: a.window };
  const need = <T>(v: T | undefined, what: string): T => {
    if (v === undefined || v === '') throw new OttoError(`missing ${what} (see otto help)`);
    return v;
  };
  const element = () => {
    if (isRef(a._[0])) return { ref: a._[0] };
    if (a._[0] !== undefined) throw new OttoError(`"${a._[0]}" is not a ref (e12, from otto mac ui); by what it says: --text "${a._[0]}"`);
    return { text: need(a.text, 'a ref (from otto mac ui), or --text'), index: num(a.index), ...where };
  };
  switch (cmd) {
    case 'windows': return { cmd };
    case 'ui': return { cmd, ...where, menu: a.menu, all: a.all, depth: num(a.depth) };
    case 'screenshot': return { cmd, ...where, full: a.full };
    case 'click': return { cmd, ...element(), right: a.right };
    case 'focus': case 'scroll': return { cmd, ...element() };
    case 'type': {
      const ref = isRef(a._[0]) ? a._[0] : undefined;
      const value = (ref ? a._.slice(1) : a._).join(' ');
      if (!value && !a._.includes('')) need(undefined, 'the text');
      return { cmd, ref, value, append: a.append, submit: a.submit, ...(ref ? {} : { text: a.text, index: num(a.index), ...where }) };
    }
    case 'key': return { cmd, key: need(a._[0], 'a key'), ...where };
    case 'tap': {
      const [x, y] = [num(a._[0]), num(a._[1])];
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new OttoError('where: otto mac tap <x> <y>');
      return { cmd, x, y, app: a.app, right: a.right, double: a.double };
    }
    case 'front': if (!a.app && !a.window) need(undefined, '--app or --window'); return { cmd, ...where };
  }
  throw new OttoError(`unknown command: otto mac ${cmd ?? ''} (see otto help)`);
}

export async function mac(config: Config, cmd: string | undefined, a: Args, out: Out) {
  const q = macRequest(cmd, a);
  const device = a.device ?? config.machine;
  if (!device) throw new OttoError('otto mac works through otto-device: join this Mac to a hub (otto setup), or name one with --device');
  const r = await (await relay(config, 'POST', `/devices/${encodeURIComponent(device)}/mac`, q)).json() as { text: string; png?: string };
  if (r.png) return out(`${saveShot(config, 'mac', Buffer.from(r.png, 'base64'), 'png')}\n${r.text}`);
  out(r.text);
}
