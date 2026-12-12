// otto send --file from another machine: the file's bytes go up (through the hub, to wherever otto-bots runs), not
// its path.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../cli/dist/main.js');

function run(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; out: string }> {
  return new Promise(resolve => {
    const p = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, ...env } });
    let out = '';
    p.stdout.on('data', d => (out += d));
    p.stderr.on('data', d => (out += d));
    p.on('close', code => resolve({ code, out }));
  });
}

test('otto send --file uploads the file to otto-bots, which keeps it in its outbox and sends it', async () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-send-'));
  process.env.OTTO_BOTS_STATE = path.join(state, 'bots');
  const { local } = await import('../local.js');
  const sent: any[] = [];
  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url ?? '/', 'http://x');
      if (!(await local(req, res, u, { send: async m => { sent.push({ ...m, bytes: fs.readFileSync(m.file!, 'utf8') }); return `${m.channel} (otto)`; }, scheduler: { timezone: 'UTC' } as any }))) res.writeHead(404).end();
    } catch (e: any) { res.writeHead(400).end(e.message); }
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-sender-'));
    fs.writeFileSync(path.join(home, 'config.toml'), `[voice]\nport = ${(server.address() as any).port}\n`);
    const file = path.join(home, 'report (final).md');
    fs.writeFileSync(file, '# made on another machine\n');
    const r = await run(['send', 'telegram', '--file', file, '--caption', 'the report'], { HOME: home, OTTO_CONFIG: path.join(home, 'config.toml'), OTTO_SENDER: 'schedule portfolio' });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /sent on telegram \(otto\)/);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].bytes, '# made on another machine\n');
    assert.equal(sent[0].caption, 'the report');
    assert.equal(sent[0].by, 'schedule portfolio');
    assert.equal(path.dirname(sent[0].file), path.join(state, 'outbox'));
    assert.match(path.basename(sent[0].file), /^\d+-report \(final\)\.md$/);
    assert.equal(fs.statSync(sent[0].file).mode & 0o777, 0o600);
    const none = await run(['send', 'telegram', '--file', path.join(home, 'nope')], { HOME: home, OTTO_CONFIG: path.join(home, 'config.toml') });
    assert.match(none.out, /no file/);
  } finally {
    server.close();
    delete process.env.OTTO_BOTS_STATE;
  }
});
