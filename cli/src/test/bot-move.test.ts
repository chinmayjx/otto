// otto bot export / import between two fake homes: the assistant moved from one machine to another.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { exportBot, homes, importBot, openArchive, projectDir, type Homes } from '../bot-move.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, '..', 'main.js');
const BOTS_CONFIG = path.resolve(here, '../../../box/bots/dist/config.js');
const STORE = path.resolve(here, '../../../box/bots/dist/schedules/store.js');

function put(file: string, data: string | object) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data, null, 2), { mode: 0o600 });
}
const json = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const mode = (file: string) => fs.statSync(file).mode & 0o777;

/** A home like the devbox's: bot "otto" with Telegram and the voice, two schedules, logs, memory, logins. */
function machineA(): Homes {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-home-a-'));
  const h = homes({ HOME: root });
  put(path.join(h.botsConfig, 'otto.json'), {
    session: 'old-session-1234',
    channels: {
      telegram: { token: '123:SECRET', owner: 42 },
      otto_voice: { provider: 'openai-live', auth: 'codex', apiKey: 'sk-test', transcription: { languages: ['en', 'hi'] } },
    },
  });
  const sched = path.join(root, '.config/otto/schedules');
  put(path.join(sched, 'portfolio.json'), { prompt: 'p', at: '09:00', cwd: path.join(root, 'code'), since: 1 });
  put(path.join(sched, 'audit.json'), { prompt: 'a', at: '21:00', device: 'devbox', cwd: '/home/ubuntu/code', since: 1 });
  const st = path.join(root, '.local/state/otto');
  put(path.join(st, 'schedules/portfolio/fired.json'), { at: 1797046200000 });
  put(path.join(st, 'schedules/portfolio/runs.jsonl'), '{"id":"r1","status":"ok"}\n');
  put(path.join(st, 'schedules/portfolio/r1.log'), 'a long run log\n');
  put(path.join(st, 'channels/telegram.jsonl'), '{"dir":"in","text":"old"}\n');
  put(path.join(st, 'channels/otto_voice.jsonl.1'), 'rotated\n');
  put(path.join(st, 'bots/otto/voice-transcript.jsonl'), '{"id":1,"text":"hi"}\n');
  put(path.join(st, 'bots/otto/files/photo.jpg'), 'jpeg');
  put(path.join(st, 'bots/otto/bot.log'), 'log\n');
  put(path.join(st, 'bots/otto/status.json'), { pid: 999999 });
  const mem = path.join(projectDir(h, path.join(root, 'code')), 'memory');
  put(path.join(mem, 'MEMORY.md'), '- [Otto](otto.md) — the app\n');
  put(path.join(mem, 'otto.md'), `paths like ${root}/code/personal/otto\n`);
  put(path.join(projectDir(h, path.join(root, 'code')), 'old-session-1234.jsonl'), 'the transcript\n');
  put(path.join(root, '.claude/.credentials.json'), '{"claude":"refresh-a"}');
  put(path.join(root, '.codex/auth.json'), '{"codex":"refresh-a"}');
  return h;
}

const machineB = (): Homes => homes({ HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'otto-home-b-')) });

function env(h: Homes): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...process.env, HOME: h.home, OTTO_CONFIG: path.join(h.home, '.config/otto/config.toml') };
  for (const k of ['OTTO_BOTS_CONFIG', 'OTTO_BOTS_STATE', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']) delete e[k];
  return e;
}

function otto(h: Homes, ...args: string[]) {
  const r = spawnSync(process.execPath, [CLI, ...args], { env: env(h), encoding: 'utf8', cwd: h.home });
  return { code: r.status, out: r.stdout + r.stderr };
}

test('the assistant moves from one home to another through the CLI, and otto-bots there reads it', () => {
  const a = machineA(), b = machineB();
  put(path.join(a.home, '.config/otto/config.toml'), '[device]\nname = "devbox"\nlocal_port = 9334\n');
  const archive = path.join(a.home, 'otto.tgz');
  const ex = otto(a, 'bot', 'export', 'otto', '--out', archive, '--sign-ins');
  assert.equal(ex.code, 0, ex.out);
  assert.match(ex.out, /readable only by you/);
  assert.equal(mode(archive), 0o600);
  const { dir, manifest } = openArchive(archive);
  fs.rmSync(dir, { recursive: true });
  const names = manifest.files.map(f => f.path).sort();
  assert.deepEqual(names, [
    'bot.json', 'memory/MEMORY.md', 'memory/otto.md', 'schedules/audit.json', 'schedules/portfolio.json',
    'sign-ins/claude.json', 'sign-ins/codex.json', 'state/bot/files/photo.jpg', 'state/bot/voice-transcript.jsonl',
    'state/channels/telegram.jsonl', 'state/schedules/portfolio/fired.json', 'state/schedules/portfolio/runs.jsonl',
  ]);
  assert.equal(manifest.from.machine, 'devbox');
  assert.equal(manifest.from.session, 'old-session-1234');
  assert.deepEqual(manifest.secret, ['bot.json', 'sign-ins/claude.json', 'sign-ins/codex.json']);

  const im = otto(b, 'bot', 'import', archive, '--schedules-device', 'devbox');
  assert.equal(im.code, 0, im.out);
  assert.match(im.out, /Imported otto \(telegram, the voice\).*new conversation \(the old one, old-sess, stays on devbox\)/);
  assert.match(im.out, /Schedule portfolio: it named no device.*runs on devbox now/);
  assert.match(im.out, /Not started/);

  const c = json(path.join(b.botsConfig, 'otto.json'));
  assert.equal(c.session, null);
  assert.equal(c.channels.telegram.token, '123:SECRET');
  assert.equal(c.channels.telegram.owner, 42);
  assert.equal(c.channels.otto_voice.provider, 'openai-live');
  assert.equal(mode(path.join(b.botsConfig, 'otto.json')), 0o600);
  // The schedule that ran on the old machine still runs there, in its folder there.
  const p = json(path.join(b.home, '.config/otto/schedules/portfolio.json'));
  assert.equal(p.device, 'devbox');
  assert.equal(p.cwd, path.join(a.home, 'code'));
  assert.equal(json(path.join(b.home, '.config/otto/schedules/audit.json')).device, 'devbox');
  assert.deepEqual(json(path.join(b.home, '.local/state/otto/schedules/portfolio/fired.json')), { at: 1797046200000 });
  assert.ok(!fs.existsSync(path.join(b.home, '.local/state/otto/schedules/portfolio/r1.log')), 'run logs only with --logs');
  assert.equal(fs.readFileSync(path.join(b.botsState, 'otto/files/photo.jpg'), 'utf8'), 'jpeg');
  assert.ok(!fs.existsSync(path.join(b.botsState, 'otto/status.json')));
  // The memory, under the new folder's project, with where the old conversation is; the transcript stays behind.
  const mem = path.join(projectDir(b, path.join(b.home, 'code')), 'memory');
  assert.match(fs.readFileSync(path.join(mem, 'previous-conversation.md'), 'utf8'), /otto sessions messages --device devbox old-session-1234/);
  assert.match(fs.readFileSync(path.join(mem, 'MEMORY.md'), 'utf8'), /^- \[Otto\].*\n- \[Previous conversation\]\(previous-conversation\.md\)/);
  assert.ok(!fs.existsSync(path.join(projectDir(b, path.join(b.home, 'code')), 'old-session-1234.jsonl')));
  assert.equal(fs.readFileSync(path.join(b.home, '.claude/.credentials.json'), 'utf8'), '{"claude":"refresh-a"}');
  assert.equal(mode(path.join(b.home, '.codex/auth.json')), 0o600);
  assert.ok(fs.statSync(path.join(b.home, 'code')).isDirectory());

  // otto-bots on B: its config loader and the scheduler's store read what was imported.
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const { loadAll } = await import(${JSON.stringify(BOTS_CONFIG)});
    const store = await import(${JSON.stringify(STORE)});
    const bots = loadAll(m => { throw new Error(m); });
    console.log(JSON.stringify({ bots: [...bots.keys()], voice: !!bots.get('otto').channels.otto_voice,
      schedules: store.names(), device: store.load('portfolio').device }));`], { env: env(b), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { bots: ['otto'], voice: true, schedules: ['audit', 'portfolio'], device: 'devbox' });

  const list = otto(b, 'bot', 'list');
  assert.match(list.out, /otto\s+telegram, voice \(openai-live, codex\): assistant\s+stopped\s+paired\s+new session\s+~\/code/);
});

test('export refuses while otto-bots runs the bot, unless --live', async () => {
  const a = machineA();
  const fake = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', 'box/bots/dist/main.js'], { stdio: 'ignore' });
  try {
    put(path.join(a.botsState, 'service.pid'), String(fake.pid));
    put(path.join(a.botsState, 'otto/status.json'), { pid: fake.pid });
    assert.throws(() => exportBot('otto', { out: path.join(a.home, 'x.tgz') }, a), /otto-bots is running otto: stop it first/);
    const r = exportBot('otto', { out: path.join(a.home, 'x.tgz'), live: true }, a);
    assert.match(r.lines.join('\n'), /--live/);
  } finally { fake.kill(); }
});

test('--logs takes the logs along; --no-schedules and --no-memory leave those out', () => {
  const a = machineA();
  const r = exportBot('otto', { out: path.join(a.home, 'x.tgz'), logs: true }, a);
  const names = r.manifest.files.map(f => f.path);
  for (const n of ['state/bot/bot.log', 'state/schedules/portfolio/r1.log', 'state/channels/otto_voice.jsonl.1']) assert.ok(names.includes(n), n);
  assert.ok(!names.some(n => n.startsWith('sign-ins/')), 'no logins without --sign-ins');
  const s = exportBot('otto', { out: path.join(a.home, 'y.tgz'), noSchedules: true, noMemory: true }, a);
  assert.ok(!s.manifest.files.some(f => /^(schedules|state\/schedules|memory)\//.test(f.path)));
});

test('import changes nothing when it can\'t finish: a bot of that name, a schedule there, another assistant', () => {
  const a = machineA();
  const archive = exportBot('otto', { out: path.join(a.home, 'x.tgz') }, a).file;

  const b = machineB();
  put(path.join(b.botsConfig, 'otto.json'), { channels: {} });
  assert.throws(() => importBot(archive, {}, b), /already a bot "otto"/);

  const c = machineB();
  put(path.join(c.home, '.config/otto/schedules/portfolio.json'), { prompt: 'mine', at: '10:00', since: 1 });
  assert.throws(() => importBot(archive, {}, c), /these schedules are here already: portfolio/);
  assert.ok(!fs.existsSync(path.join(c.botsConfig, 'otto.json')));
  assert.ok(!fs.existsSync(path.join(c.home, '.local/state/otto')), 'no state written either');
  importBot(archive, { noSchedules: true }, c);
  assert.equal(json(path.join(c.home, '.config/otto/schedules/portfolio.json')).prompt, 'mine');
  assert.ok(!fs.existsSync(path.join(c.home, '.local/state/otto/schedules/portfolio')));

  const d = machineB();
  put(path.join(d.botsConfig, 'assistant.json'), { channels: { otto_voice: { provider: 'android' } } });
  assert.throws(() => importBot(archive, { as: 'otto2' }, d), /assistant is the assistant here/);
});

test('a damaged or foreign archive is refused', () => {
  const a = machineA();
  const archive = exportBot('otto', { out: path.join(a.home, 'x.tgz') }, a).file;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-tamper-'));
  spawnSync('tar', ['-xzf', archive, '-C', dir]);
  fs.appendFileSync(path.join(dir, 'bot.json'), ' ');
  const bad = path.join(dir, '..', `${path.basename(dir)}.tgz`);
  spawnSync('tar', ['-czf', bad, '-C', dir, '.']);
  assert.throws(() => importBot(bad, {}, machineB()), /damaged: bot.json/);
  const m = json(path.join(dir, 'manifest.json'));
  m.files.push({ path: '../escape', size: 0, sha256: '' });
  put(path.join(dir, 'manifest.json'), m);
  spawnSync('tar', ['-czf', bad, '-C', dir, '.']);
  assert.throws(() => importBot(bad, {}, machineB()), /unsafe path: \.\.\/escape/);
  fs.writeFileSync(bad, 'not a tar');
  assert.throws(() => importBot(bad, {}, machineB()), /can't read/);
});

test('logs already here keep their lines after the archive\'s; a device-less schedule moves to this home; logins here are kept', () => {
  const a = machineA();
  const archive = exportBot('otto', { out: path.join(a.home, 'x.tgz'), signIns: true }, a).file;
  const b = machineB();
  put(path.join(b.home, '.local/state/otto/channels/telegram.jsonl'), '{"dir":"out","text":"new"}\n');
  put(path.join(b.home, '.codex/auth.json'), '{"codex":"own"}');
  const r = importBot(archive, {}, b);
  assert.equal(fs.readFileSync(path.join(b.home, '.local/state/otto/channels/telegram.jsonl'), 'utf8'),
    '{"dir":"in","text":"old"}\n{"dir":"out","text":"new"}\n');
  assert.equal(json(path.join(b.home, '.config/otto/schedules/portfolio.json')).cwd, path.join(b.home, 'code'));
  assert.match(r.lines.join('\n'), /Schedule portfolio: names no device, so it runs here/);
  assert.match(r.lines.join('\n'), /Codex login: one is here already, kept/);
  assert.equal(fs.readFileSync(path.join(b.home, '.codex/auth.json'), 'utf8'), '{"codex":"own"}');
  assert.match(r.lines.join('\n'), /Claude login: in /);
});

test('a bot with its own folder keeps it, relative to the new home', () => {
  const a = machineA();
  const c = json(path.join(a.botsConfig, 'otto.json'));
  put(path.join(a.botsConfig, 'otto.json'), { ...c, cwd: path.join(a.home, 'work/assistant') });
  put(path.join(projectDir(a, path.join(a.home, 'work/assistant')), 'memory/MEMORY.md'), '- x\n');
  const archive = exportBot('otto', { out: path.join(a.home, 'x.tgz'), noSchedules: true }, a).file;
  const b = machineB();
  importBot(archive, { as: 'helper', from: 'lenovo' }, b);
  assert.equal(json(path.join(b.botsConfig, 'helper.json')).cwd, path.join(b.home, 'work/assistant'));
  const mem = path.join(projectDir(b, path.join(b.home, 'work/assistant')), 'memory');
  assert.match(fs.readFileSync(path.join(mem, 'previous-conversation.md'), 'utf8'), /--device lenovo old-session-1234/);
});
