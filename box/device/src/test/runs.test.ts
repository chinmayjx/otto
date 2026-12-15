// Headless runs on a device (runs.ts), against a fake agent: started, answered while going and after, refused when
// the request is wrong or the id was used, stopped, and answered as failed when the process that ran one is gone.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Launch, Launcher, Outcome } from '@otto/cli/headless';
import { Runs } from '../runs.js';

function fakeAgent() {
  const runs: { l: Launch; finish: (o: Outcome) => void; stopped: boolean }[] = [];
  const launch: Launcher = l => {
    let finish!: (o: Outcome) => void;
    const done = new Promise<Outcome>(r => { finish = r; });
    const r = { l, finish, stopped: false };
    runs.push(r);
    return { done, stop: () => { r.stopped = true; finish({ status: 'timeout', result: 'stopped' }); } };
  };
  return { runs, launch };
}
const settle = () => new Promise(r => setTimeout(r, 10));

test('runs: started with the prompt, folder and only OTTO_ env; answered going, then done; ids used once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-runs-test-'));
  const agent = fakeAgent();
  const runs = new Runs(() => {}, dir, { claude: agent.launch });
  const started = runs.start({ id: 'r1', schedule: 'portfolio', prompt: 'Report.', cwd: os.tmpdir(), timeoutMs: 5, env: { OTTO_SCHEDULE: 'portfolio', PATH: '/evil', OTTO_X: 5 } });
  assert.equal(started.status, 'running');
  const l = agent.runs[0].l;
  assert.equal(l.prompt, 'Report.');
  assert.equal(l.cwd, os.tmpdir());
  assert.deepEqual(l.env, { OTTO_SCHEDULE: 'portfolio' });
  assert.equal(l.timeoutMs, 10_000, 'never under ten seconds');
  assert.equal(l.log, path.join(dir, 'r1.log'));
  assert.equal(runs.get('r1')!.status, 'running');
  assert.throws(() => runs.start({ id: 'r1', prompt: 'Again.' }), (e: any) => e.status === 409);
  agent.runs[0].finish({ status: 'ok', session: 'abc', transcript: '/t.jsonl', result: 'Sent.' });
  await settle();
  const done = runs.get('r1')!;
  assert.deepEqual([done.status, done.session, done.transcript, done.result, done.schedule], ['ok', 'abc', '/t.jsonl', 'Sent.', 'portfolio']);
  assert.ok(done.ended);
  assert.equal(fs.statSync(path.join(dir, 'r1.json')).mode & 0o777, 0o600);
});

test('runs: refused without an id, a prompt, a known agent or a real folder; stopped when asked', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-runs-test-'));
  const agent = fakeAgent();
  const runs = new Runs(() => {}, dir, { claude: agent.launch });
  for (const b of [{ prompt: 'x' }, { id: '../x', prompt: 'x' }, { id: 'a' }, { id: 'a', prompt: 'x', agent: 'nope' }, { id: 'a', prompt: 'x', cwd: '/no/such/folder' }]) {
    assert.throws(() => runs.start(b), (e: any) => e.status === 400, JSON.stringify(b));
  }
  assert.equal(agent.runs.length, 0);
  assert.equal(runs.get('a'), null);
  assert.equal(runs.get('../x'), null);
  runs.start({ id: 'a', prompt: 'x', cwd: os.tmpdir() });
  assert.equal(runs.stop('nope'), false);
  assert.equal(runs.stop('a'), true);
  await settle();
  assert.equal(agent.runs[0].stopped, true);
  assert.equal(runs.get('a')!.status, 'timeout');
  assert.equal(runs.stop('a'), false, 'over already');
});

test('runs: one that was going when this process stopped is answered as failed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-runs-test-'));
  const agent = fakeAgent();
  new Runs(() => {}, dir, { claude: agent.launch }).start({ id: 'r1', prompt: 'x', cwd: os.tmpdir() });
  const after = new Runs(() => {}, dir, { claude: agent.launch }).get('r1')!;
  assert.equal(after.status, 'failed');
  assert.match(after.result!, /restarted while the run was going/);
});
