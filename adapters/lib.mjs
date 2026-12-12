// What the adapters share: where Otto is, the instructions block, and small file edits that leave the rest of
// a user's file as it was.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Where Otto is: an installed copy says (OTTO_ROOT, its stable path: ~/.local/share/otto/current, not the version's
// folder), else the checkout this file is in.
export const OTTO = process.env.OTTO_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/**
 * How agents' configs run an Otto command (the eyes MCP server, the session id): through the installed otto (OTTO_BIN,
 * which brings its own Node and survives updates), else this checkout's files with the Node running now.
 */
export function ottoCommand(...args) {
  if (process.env.OTTO_BIN) return { command: process.env.OTTO_BIN, args };
  const file = { eyes: 'mcp/dist/main.js', 'session-id': `adapters/${args[1]}/session.mjs` }[args[0]];
  return { command: process.execPath, args: [path.join(OTTO, file)] };
}
export const shellWords = ({ command, args }) => [command, ...args].map(w => /^[\w./:@-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`).join(' ');
export const HOME = process.env.HOME;

const BEGIN = '<!-- otto:begin (managed by otto/adapters; edits inside are replaced) -->';
const END = '<!-- otto:end -->';

/** Puts Otto's instructions into an agent's instructions file, between markers, replacing an earlier copy. */
export function installInstructions(file) {
  const block = `${BEGIN}\n${fs.readFileSync(path.join(OTTO, 'adapters/instructions.md'), 'utf8').trim()}\n${END}`;
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch {}
  const re = new RegExp(`${escape(BEGIN)}[\\s\\S]*?${escape(END)}`);
  text = re.test(text) ? text.replace(re, block) : `${text.replace(/\s*$/, '')}${text.trim() ? '\n\n' : ''}${block}\n`;
  write(file, text);
}

export function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Keep a symlinked file a symlink (e.g. ~/.codex/AGENTS.md -> ~/.claude/CLAUDE.md).
  const real = fs.existsSync(file) ? fs.realpathSync(file) : file;
  fs.writeFileSync(real + '.otto-tmp', text);
  fs.renameSync(real + '.otto-tmp', real);
}

/** The first line of a prompt, shortened, as a tab group's title. */
export function titleOf(text) {
  const first = String(text).split('\n').map(s => s.trim()).find(Boolean) ?? '';
  return first.length > 40 ? first.slice(0, 40).replace(/\s+\S*$/, '') + '…' : first;
}

/**
 * What was said in a message Otto passed on: without its first line, who sent it (otto sessions send, start): "[From X
 * via Otto]", "[From X via Otto. It asks for a response: …]", "[Reply from X via Otto, to request …]", and the older
 * "[From X via Otto. Reply to the user with: …]".
 */
export const unheaded = t => String(t ?? '').replace(/^\[(?:From|Reply from) [^\n]*? via Otto(?:[.,][^\n]*)?\]\s*/, '');

const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Searching what the agents keep on disk (their transcripts), for `otto sessions search` and the app's Chats search.

const RG = [process.env.OTTO_RG, '/opt/homebrew/bin/rg', '/usr/local/bin/rg', '/usr/bin/rg', '/bin/rg'].filter(Boolean);
let rgFound;
/** ripgrep, if this machine has it: OTTO_RG, a usual place, else rg on the PATH (a LaunchAgent's PATH is short). */
function rg() {
  if (rgFound !== undefined) return rgFound;
  rgFound = RG.find(f => { try { fs.accessSync(f, fs.constants.X_OK); return true; } catch { return false; } }) ?? null;
  if (!rgFound) for (const d of (process.env.PATH ?? '').split(path.delimiter)) {
    const f = path.join(d, 'rg');
    try { fs.accessSync(f, fs.constants.X_OK); rgFound = f; break; } catch {}
  }
  return rgFound;
}

/** Lines longer than this are a tool's output or a file, not something said: left out of a search. */
const LONG = 20_000;

/**
 * The lines of the *.jsonl files under dir that contain text (any case): [{ file, line }]. ripgrep when there is one
 * (a gigabyte of transcripts in about a tenth of a second), else read here.
 */
export async function grepFiles(dir, text) {
  if (!text) return [];
  try { fs.accessSync(dir); } catch { return []; }
  const bin = rg();
  if (!bin) return grepHere(dir, text);
  const { execFile } = await import('node:child_process');
  return new Promise(resolve => {
    execFile(bin, ['--ignore-case', '--fixed-strings', '--null', '--with-filename', '--no-line-number', '--no-heading',
      '--max-columns', String(LONG), '--glob', '*.jsonl', '--no-messages', '-e', text, dir],
    { maxBuffer: 64 << 20, timeout: 20_000 }, (_err, stdout) => {
      const out = [];
      for (const l of String(stdout ?? '').split('\n')) {
        const i = l.indexOf('\0');
        if (i > 0 && !l.includes('[Omitted long line')) out.push({ file: l.slice(0, i), line: l.slice(i + 1) });
      }
      resolve(out);
    });
  });
}

function grepHere(dir, text) {
  const needle = text.toLowerCase(), out = [];
  const walk = d => {
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.jsonl')) {
        let body;
        try { body = fs.readFileSync(p, 'utf8'); } catch { continue; }
        if (!body.toLowerCase().includes(needle)) continue;
        for (const line of body.split('\n')) if (line.length <= LONG && line.toLowerCase().includes(needle)) out.push({ file: p, line });
      }
    }
  };
  walk(dir);
  return out;
}

/** Around text's first place in s (any case), on one line, for a search result: null when it isn't there. */
export function snippet(s, text, before = 50, after = 90) {
  const flat = String(s).replace(/\s+/g, ' ').trim();
  const i = flat.toLowerCase().indexOf(text.toLowerCase());
  if (i < 0) return null;
  const start = Math.max(0, i - before), end = Math.min(flat.length, i + text.length + after);
  const cut = flat.slice(start, end).replace(start ? /^\S*\s/ : /^/, '').replace(end < flat.length ? /\s\S*$/ : /$/, '');
  return (start ? '…' : '') + cut + (end < flat.length ? '…' : '');
}
