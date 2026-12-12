// `otto bot export` and `otto bot import`: a bot moved from one machine to another (the assistant, from a device to
// the hub's container). The export is one archive (tar.gz, 0600) of what the bot is besides its agent's sign-ins:
//
//   manifest.json            what's in it (each file's size and sha256), and where it came from
//   bot.json                 the bot's config (~/.config/otto/bots/<name>.json): its channels with their tokens and
//                            keys, the voice's settings. Secret.
//   schedules/<s>.json       the schedules (~/.config/otto/schedules/), which otto-bots runs beside its bots
//   state/bot/…              the bot's state: the voice's history, files the user sent (its log with --logs)
//   state/channels/…         the channels' logs (otto channel log)
//   state/schedules/<s>/…    each schedule's runs.jsonl and fired.json (its runs' logs with --logs)
//   memory/…                 the agent's memory (Claude Code's, for the bot's folder), as a copy
//   sign-ins/{claude,codex}.json   only with --sign-ins: Claude Code's and Codex's logins. Secret.
//
// The import puts each where this machine keeps it and makes it fit here: a new conversation (the old one stays on
// the machine it ran on, and the memory says where), the bot's folder and device-less schedules' folders moved from
// the old home to this one, schedules with no device given one (--schedules-device), so they run where they ran.
// The bot isn't started unless --start: only one machine may hold a Telegram token, or answer the voice, at a time.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { OttoError } from './lib.js';

export const FORMAT = 'otto-bot/1';
const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

/** Where this machine keeps what a bot is. From the environment, as otto-bots and Claude Code find them. */
export interface Homes {
  home: string;
  botsConfig: string; // ~/.config/otto/bots
  botsState: string; // ~/.local/state/otto/bots
  claude: string; // ~/.claude
  codex: string; // ~/.codex
}

export function homes(env: NodeJS.ProcessEnv = process.env): Homes {
  const home = env.HOME || os.homedir();
  const expand = (p: string) => p.replace(/^~(?=\/|$)/, home);
  return {
    home,
    botsConfig: expand(env.OTTO_BOTS_CONFIG || '~/.config/otto/bots'),
    botsState: expand(env.OTTO_BOTS_STATE || '~/.local/state/otto/bots'),
    claude: expand(env.CLAUDE_CONFIG_DIR || '~/.claude'),
    codex: expand(env.CODEX_HOME || '~/.codex'),
  };
}

const schedulesDir = (h: Homes) => path.join(path.dirname(h.botsConfig), 'schedules');
const ottoState = (h: Homes) => path.dirname(h.botsState);
/** Claude Code's folder for a project: its path with every other character than a letter or digit as "-". */
export const projectDir = (h: Homes, cwd: string) => path.join(h.claude, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
const botCwd = (h: Homes, c: any) => (c.cwd ? String(c.cwd).replace(/^~(?=\/|$)/, h.home) : path.join(h.home, 'code'));
const SIGN_INS: Record<string, (h: Homes) => string> = {
  'sign-ins/claude.json': h => path.join(h.claude, '.credentials.json'),
  'sign-ins/codex.json': h => path.join(h.codex, 'auth.json'),
};

export interface Manifest {
  format: string;
  bot: string;
  created: string;
  from: { host: string; machine: string | null; home: string; cwd: string; session: string | null; version: string | null };
  /** Files that hold secrets: the bot's tokens and keys, the sign-ins. */
  secret: string[];
  files: { path: string; size: number; sha256: string }[];
}

const sha256 = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** Every plain file under a folder, as paths relative to it (links, sockets and the like left out). */
function walk(dir: string, rel = ''): string[] {
  let ents: fs.Dirent[];
  try { ents = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }); } catch { return []; }
  return ents.sort((a, b) => a.name.localeCompare(b.name)).flatMap(e => {
    const r = path.join(rel, e.name);
    return e.isDirectory() ? walk(dir, r) : e.isFile() ? [r] : [];
  });
}

function readJson(file: string): any {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/** Whether otto-bots on this machine is running this bot now (its status file names a live otto-bots). */
export function running(name: string, h: Homes): boolean {
  const s = readJson(path.join(h.botsState, name, 'status.json'));
  const pid = Number(readJson(path.join(h.botsState, 'service.pid')));
  if (!s?.pid || s.pid !== pid) return false;
  try { return /bots\/dist\/main\.js|otto-bots/.test(fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8')); } catch { return false; }
}

const kb = (n: number) => (n < 1024 * 1024 ? `${Math.ceil(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

export interface ExportOptions {
  out?: string;
  /** The bot's log and the schedules' run logs too (big, and only history). */
  logs?: boolean;
  /** Claude Code's and Codex's logins too. */
  signIns?: boolean;
  /** Export while otto-bots runs the bot (a rehearsal): what it writes meanwhile isn't in the archive. */
  live?: boolean;
  noSchedules?: boolean;
  noMemory?: boolean;
  force?: boolean;
  /** This machine's name on the hub, for the memory's note on where the old conversation is. */
  machine?: string | null;
  version?: string | null;
}

export function exportBot(name: string, o: ExportOptions = {}, h: Homes = homes()): { file: string; manifest: Manifest; lines: string[] } {
  if (!NAME.test(name)) throw new OttoError(`a bot's name is letters, digits, - and _ (got "${name}")`);
  const configFile = path.join(h.botsConfig, `${name}.json`);
  const config = readJson(configFile);
  if (!config) throw new OttoError(`no bot "${name}" here (${configFile})`);
  if (!o.live && running(name, h)) {
    throw new OttoError(`otto-bots is running ${name}: stop it first (sudo systemctl stop otto-bots), so nothing changes `
      + 'after the export and only one machine answers its channels. --live exports it anyway, for a rehearsal.');
  }
  const out = path.resolve(o.out ?? `otto-bot-${name}.tgz`);
  if (fs.existsSync(out) && !o.force) throw new OttoError(`${out} is there already (--force replaces it)`);

  const entries: { from: string; to: string }[] = [{ from: configFile, to: 'bot.json' }];
  const secret = ['bot.json'];
  if (!o.noSchedules) {
    for (const f of walk(schedulesDir(h)).filter(f => /^[^/]+\.json$/.test(f))) {
      entries.push({ from: path.join(schedulesDir(h), f), to: `schedules/${f}` });
      const s = f.slice(0, -5);
      const dir = path.join(ottoState(h), 'schedules', s);
      for (const g of walk(dir).filter(g => g === 'runs.jsonl' || g === 'fired.json' || (o.logs && g.endsWith('.log')))) {
        entries.push({ from: path.join(dir, g), to: `state/schedules/${s}/${g}` });
      }
    }
  }
  const state = path.join(h.botsState, name);
  for (const f of walk(state)) {
    if (f === 'voice-transcript.jsonl' || f.startsWith('files/') || (o.logs && /^bot\.log(\.1)?$/.test(f))) {
      entries.push({ from: path.join(state, f), to: `state/bot/${f}` });
    }
  }
  const channels = path.join(ottoState(h), 'channels');
  for (const f of walk(channels).filter(f => f.endsWith('.jsonl') || (o.logs && /\.jsonl\.\d+$/.test(f)))) {
    entries.push({ from: path.join(channels, f), to: `state/channels/${f}` });
  }
  const cwd = botCwd(h, config);
  if (!o.noMemory && (config.agent ?? 'claude') === 'claude') {
    const mem = path.join(projectDir(h, cwd), 'memory');
    for (const f of walk(mem)) entries.push({ from: path.join(mem, f), to: `memory/${f}` });
  }
  if (o.signIns) {
    for (const [to, at] of Object.entries(SIGN_INS)) {
      if (!fs.existsSync(at(h))) throw new OttoError(`no ${at(h)} to take along (--sign-ins)`);
      entries.push({ from: at(h), to });
      secret.push(to);
    }
  }

  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-bot-export-'));
  try {
    const files: Manifest['files'] = [];
    for (const e of entries) {
      const to = path.join(stage, e.to);
      fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
      fs.copyFileSync(e.from, to);
      fs.chmodSync(to, 0o600);
      files.push({ path: e.to, size: fs.statSync(to).size, sha256: sha256(to) });
    }
    const manifest: Manifest = {
      format: FORMAT, bot: name, created: new Date().toISOString(),
      from: { host: os.hostname(), machine: o.machine ?? null, home: h.home, cwd, session: config.session ?? null, version: o.version ?? null },
      secret, files,
    };
    fs.writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
    fs.writeFileSync(out, '', { mode: 0o600 });
    fs.chmodSync(out, 0o600);
    const r = spawnSync('tar', ['-czf', out, '-C', stage, '.'], { encoding: 'utf8' });
    if (r.status !== 0) { fs.rmSync(out, { force: true }); throw new OttoError(`tar: ${r.stderr || r.error?.message}`); }
    const count = (p: string) => files.filter(f => f.path.startsWith(p)).length;
    const lines = [
      `Exported ${name} to ${out} (${kb(fs.statSync(out).size)}, readable only by you). It holds its tokens and keys${o.signIns ? ' and your Claude and Codex logins' : ''}:`
        + ' carry it machine to machine yourself, and delete it once it\'s imported.',
      `  config, ${count('schedules/')} schedules, ${count('state/channels/')} channel logs, ${count('state/bot/')} bot files, ${count('memory/')} memory files`
        + `${o.signIns ? ', 2 sign-ins' : ''}`,
      `  memory from ${path.join(projectDir(h, cwd), 'memory')}${o.signIns ? `; logins from ${h.claude} and ${h.codex}` : ''}`
        + ` (Claude Code's folder: CLAUDE_CONFIG_DIR, else ~/.claude)`,
    ];
    if (o.live) lines.push('  --live: the bot kept running, so what it does from now on isn\'t in the archive.');
    return { file: out, manifest, lines };
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

export interface ImportOptions {
  /** Import under another name. */
  as?: string;
  /** Schedules that name no device run on this one (they ran on the machine they came from). */
  schedulesDevice?: string;
  noSchedules?: boolean;
  /** Replace what's here already: the bot, schedules, files. */
  force?: boolean;
  /** Replace logins that are here already and differ. */
  replaceSignIns?: boolean;
  /** The device the old conversation stays on (default: the one the export names). */
  from?: string;
}

/** A path inside the archive: relative, no "." or ".." parts, nothing odd. */
const safe = (p: string) => !!p && !p.startsWith('/') && !/[\\\0]/.test(p) && p.split('/').every(x => x && x !== '.' && x !== '..');

/** Reads and checks an archive: every file the manifest names is there, whole. The caller removes `dir`. */
export function openArchive(file: string): { dir: string; manifest: Manifest } {
  if (!fs.existsSync(file)) throw new OttoError(`no ${file}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-bot-import-'));
  const r = spawnSync('tar', ['-xzf', file, '-C', dir, '--no-same-owner', '--no-same-permissions'], { encoding: 'utf8' });
  try {
    if (r.status !== 0) throw new OttoError(`can't read ${file}: ${r.stderr || r.error?.message}`);
    const manifest: Manifest = readJson(path.join(dir, 'manifest.json'));
    if (manifest?.format !== FORMAT) throw new OttoError(`${file} isn't an otto bot export (no ${FORMAT} manifest)`);
    const unsafe = manifest.files.find(f => !safe(f.path));
    if (unsafe) throw new OttoError(`the archive names an unsafe path: ${unsafe.path}`);
    for (const f of manifest.files) {
      const at = path.join(dir, f.path);
      if (!fs.existsSync(at) || sha256(at) !== f.sha256) throw new OttoError(`the archive is damaged: ${f.path} doesn't match its manifest`);
    }
    return { dir, manifest };
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

function writeFile(to: string, data: Buffer | string) {
  fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
  const tmp = `${to}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, to);
}

export function importBot(file: string, o: ImportOptions = {}, h: Homes = homes()): { name: string; lines: string[] } {
  const { dir, manifest } = openArchive(path.resolve(file));
  try {
    const name = o.as ?? manifest.bot;
    if (!NAME.test(name)) throw new OttoError(`a bot's name is letters, digits, - and _ (got "${name}")`);
    const has = (p: string) => manifest.files.some(f => f.path === p);
    const list = (prefix: string) => manifest.files.map(f => f.path).filter(p => p.startsWith(prefix));
    const src = (p: string) => path.join(dir, p);
    const fromHome = manifest.from.home;
    const rehome = (p: string) => (p === fromHome || p.startsWith(fromHome + '/') ? h.home + p.slice(fromHome.length) : p);
    const lines: string[] = [];

    // Everything that would be replaced is checked first: nothing is written when the import can't finish.
    const configFile = path.join(h.botsConfig, `${name}.json`);
    if (fs.existsSync(configFile) && !o.force) throw new OttoError(`there is already a bot "${name}" here (--force replaces it, or --as <name>)`);
    const schedules = o.noSchedules ? [] : list('schedules/');
    const scheduleFile = (p: string) => path.join(schedulesDir(h), path.basename(p));
    const clash = schedules.filter(p => fs.existsSync(scheduleFile(p)));
    if (clash.length && !o.force) throw new OttoError(`these schedules are here already: ${clash.map(p => path.basename(p, '.json')).join(', ')} (--force replaces them, or --no-schedules)`);
    const voice = readJson(src('bot.json'))?.channels?.otto_voice;
    if (voice) {
      for (const f of walk(h.botsConfig).filter(f => /^[^/]+\.json$/.test(f) && f !== `${name}.json`)) {
        if (readJson(path.join(h.botsConfig, f))?.channels?.otto_voice) {
          throw new OttoError(`${f.slice(0, -5)} is the assistant here (it has the voice): only one bot can be. `
            + `otto bot voice ${f.slice(0, -5)} --off first, or import into another instance.`);
        }
      }
    }

    // The state, before the configs that use it (the scheduler reads schedules as they appear: fired.json first,
    // so a schedule that already ran today doesn't run again).
    const state = path.join(h.botsState, name);
    const keep: string[] = [];
    const place = (from: string, to: string) => {
      if (fs.existsSync(to)) {
        // A log here already (e.g. the instance's own notifications): the archive's, older, goes in front of it.
        if (to.endsWith('.jsonl')) { writeFile(to, Buffer.concat([fs.readFileSync(src(from)), fs.readFileSync(to)])); return; }
        if (!o.force) { keep.push(to); return; }
      }
      writeFile(to, fs.readFileSync(src(from)));
    };
    for (const p of list('state/bot/')) place(p, path.join(state, p.slice('state/bot/'.length)));
    for (const p of list('state/channels/')) place(p, path.join(ottoState(h), 'channels', p.slice('state/channels/'.length)));
    if (!o.noSchedules) for (const p of list('state/schedules/')) place(p, path.join(ottoState(h), 'schedules', p.slice('state/schedules/'.length)));

    // The bot: a new conversation, in the same folder relative to the home.
    const config = readJson(src('bot.json'));
    const oldSession = config.session ?? manifest.from.session;
    config.session = null;
    if (config.cwd) config.cwd = rehome(String(config.cwd));
    const cwd = botCwd(h, config);
    fs.mkdirSync(cwd, { recursive: true });

    // The memory, as a copy (the original stays where it was); and a note on where the old conversation is.
    const memories = list('memory/');
    if (memories.length) {
      const mem = path.join(projectDir(h, cwd), 'memory');
      let skipped = 0;
      for (const p of memories) {
        const to = path.join(mem, p.slice('memory/'.length));
        if (fs.existsSync(to) && !o.force) { skipped++; continue; }
        writeFile(to, fs.readFileSync(src(p)));
      }
      const from = o.from ?? manifest.from.machine ?? manifest.from.host;
      if (oldSession) {
        const day = manifest.created.slice(0, 10);
        writeFile(path.join(mem, 'previous-conversation.md'), [
          '---', 'name: previous-conversation',
          `description: "Until ${day} this assistant ran on ${from}; its old conversation and the paths in these memories are there"`,
          'metadata:', '  type: reference', '---', '',
          `Until ${day} you ran on ${from} (bot ${manifest.bot}, folder ${manifest.from.cwd}), in a conversation that is still there:`,
          `\`otto sessions messages --device ${from} ${oldSession}\` reads it (\`--limit N\`, \`--before …\` for older parts).`,
          '',
          `The memories from before then were written there. Paths in them (${fromHome}/…) are ${from}'s, not this machine's,`,
          `and tools they mention (local CLIs, the desktop, files) are used through a chat on ${from}: \`otto sessions start --device ${from} …\`.`,
          '',
        ].join('\n'));
        const index = path.join(mem, 'MEMORY.md');
        const text = fs.existsSync(index) ? fs.readFileSync(index, 'utf8') : '';
        if (!text.includes('(previous-conversation.md)')) {
          writeFile(index, `${text}${text && !text.endsWith('\n') ? '\n' : ''}- [Previous conversation](previous-conversation.md) — until ${day} on ${from}: how to read it; memory paths are ${from}'s\n`);
        }
      }
      lines.push(`Memory: ${memories.length - skipped} files into ${mem}${skipped ? ` (${skipped} were here already, kept)` : ''}.`);
    }

    // The logins, only where there are none, or the same.
    for (const [p, at] of Object.entries(SIGN_INS)) {
      if (!has(p)) continue;
      const to = at(h), data = fs.readFileSync(src(p));
      const what = p.includes('claude') ? 'Claude' : 'Codex';
      if (fs.existsSync(to) && !fs.readFileSync(to).equals(data) && !o.replaceSignIns) {
        lines.push(`${what} login: one is here already, kept (--replace-sign-ins replaces it).`);
        continue;
      }
      fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
      writeFile(to, data);
      lines.push(`${what} login: in ${to}.`);
    }

    for (const p of schedules) {
      const s = readJson(src(p));
      const n = path.basename(p, '.json');
      if (!s.device && o.schedulesDevice) {
        s.device = o.schedulesDevice;
        lines.push(`Schedule ${n}: it named no device, so it ran on ${manifest.from.machine ?? manifest.from.host}; it runs on ${o.schedulesDevice} now (folder ${s.cwd ?? '~/code'} there).`);
      } else if (!s.device) {
        if (s.cwd) s.cwd = rehome(String(s.cwd));
        lines.push(`Schedule ${n}: names no device, so it runs here, in this machine's ${s.cwd ?? '~/code'}.`);
      } else lines.push(`Schedule ${n}: runs on ${s.device}, as before.`);
      writeFile(scheduleFile(p), JSON.stringify(s, null, 2) + '\n');
    }

    fs.mkdirSync(h.botsConfig, { recursive: true, mode: 0o700 });
    writeFile(configFile, JSON.stringify(config, null, 2) + '\n');
    const kinds = Object.keys(config.channels ?? {}).map(k => (k === 'otto_voice' ? 'the voice' : k));
    lines.unshift(`Imported ${name} (${kinds.join(', ') || 'no channels'}), working in ${cwd}, in a new conversation`
      + `${oldSession ? ` (the old one, ${String(oldSession).slice(0, 8)}, stays on ${o.from ?? manifest.from.machine ?? manifest.from.host})` : ''}.`);
    if (keep.length) lines.push(`Kept what was here already: ${keep.map(f => f.replace(h.home, '~')).join(', ')} (--force replaces).`);
    return { name, lines };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
