// An artifact's pages as images, for readers that can't show a PDF (the hub's Kindle pages, box/relay/src/ink.ts):
// GET /artifact-pages/<artifact>/<version>/<page>.png, a page of a PDF artifact (or of the PDF the artifact hub made of
// an office file), grey, the width of the Kindle's text column. On the machine that forwards the artifact hub
// ([device.forward.artifacts], the hub's host), with poppler's pdftoppm. Each page is made the first time it's asked
// for and kept (a version never changes); a few at a time, since a reader asks for all its pages at once.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import type { Forward } from './forward.js';

export const PAGE_W = 718; // the Kindle's 758 px less its reader's margins
const MAX_PAGES = 80, MAX_PDF = 60_000_000, AT_ONCE = 2, KEEP_DAYS = 30;
const DIR = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'otto', 'artifact-pages');

/** A GET of the artifact hub: its body (null on a 404). */
function hubGet(f: Forward, p: string, limit: number): Promise<Buffer | null> {
  const url = new URL(f.url.pathname.replace(/\/$/, '') + p, f.url);
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).get(url, { headers: f.headers, timeout: 60_000 }, r => {
      if (r.statusCode === 404) { r.resume(); return resolve(null); }
      if (r.statusCode !== 200) { r.resume(); return reject(new Error(`the artifact hub said ${r.statusCode}`)); }
      const parts: Buffer[] = [];
      let n = 0;
      r.on('data', (c: Buffer) => { n += c.length; if (n > limit) { req.destroy(new Error('too big')); return; } parts.push(c); });
      r.on('end', () => resolve(Buffer.concat(parts)));
      r.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('the artifact hub took too long')));
    req.on('error', reject);
  });
}

let running = 0;
const queue: (() => void)[] = [];
const turn = () => new Promise<void>(r => { if (running < AT_ONCE) { running++; r(); } else queue.push(() => { running++; r(); }); });
const done = () => { running--; queue.shift()?.(); };
const fetching = new Map<string, Promise<string | null>>(); // a version's PDF, one download at a time

/** The version's PDF on disk (downloaded once), or null when it has none (not a PDF or office file, or missing). */
function pdfOf(f: Forward, aid: string, n: number): Promise<string | null> {
  const dir = path.join(DIR, `${aid}-v${n}`), file = path.join(dir, 'doc.pdf');
  if (fs.existsSync(file)) return Promise.resolve(file);
  const key = `${aid}/${n}`;
  if (!fetching.has(key)) {
    fetching.set(key, (async () => {
      const meta = await hubGet(f, `/api/artifacts/${aid}/versions/${n}`, 1 << 20);
      if (!meta) return null;
      const kind = JSON.parse(meta.toString('utf8')).kind;
      if (kind !== 'pdf' && kind !== 'office') return null;
      const pdf = await hubGet(f, `/a/${aid}/v${n}/${kind === 'pdf' ? 'file' : 'preview.pdf'}`, MAX_PDF);
      if (!pdf) return null;
      prune();
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file + '.part', pdf);
      fs.renameSync(file + '.part', file);
      return file;
    })().finally(() => fetching.delete(key)));
  }
  return fetching.get(key)!;
}

/** Versions not looked at for KEEP_DAYS go. */
function prune() {
  let names: string[] = [];
  try { names = fs.readdirSync(DIR); } catch { return; }
  for (const d of names) {
    try { if (Date.now() - fs.statSync(path.join(DIR, d)).atimeMs > KEEP_DAYS * 86_400_000) fs.rmSync(path.join(DIR, d), { recursive: true, force: true }); } catch {}
  }
}

/** Page `page` of the version as a PNG file, made the first time. */
async function pageOf(f: Forward, aid: string, n: number, page: number): Promise<string | null> {
  const pdf = await pdfOf(f, aid, n);
  if (!pdf) return null;
  const out = path.join(path.dirname(pdf), `${page}.png`);
  if (fs.existsSync(out)) return out;
  await turn();
  try {
    if (fs.existsSync(out)) return out;
    const base = path.join(path.dirname(pdf), `p${page}-${process.pid}`);
    await new Promise<void>((resolve, reject) => execFile('pdftoppm',
      ['-gray', '-png', '-singlefile', '-f', String(page), '-l', String(page), '-scale-to-x', String(PAGE_W), '-scale-to-y', '-1', pdf, base],
      { timeout: 60_000 }, e => (e ? reject(new Error(`pdftoppm: ${e.message.split('\n')[0]}`)) : resolve())));
    if (!fs.existsSync(base + '.png')) return null; // past the last page
    fs.renameSync(base + '.png', out);
    return out;
  } finally { done(); }
}

/** Serves /artifact-pages/…; false when the path isn't one. */
export function servePages(req: http.IncomingMessage, res: http.ServerResponse, forward: Forward | undefined, log = console.log): boolean {
  const m = (req.url ?? '').match(/^\/artifact-pages\/([A-Za-z0-9_-]{6,64})\/(\d{1,5})\/(\d{1,3})\.png$/);
  if (!m) return false;
  const say = (code: number, text: string) => { res.writeHead(code, { 'content-type': 'text/plain' }); res.end(text + '\n'); };
  if (!forward) return say(404, 'no artifact hub forwarded here'), true;
  const page = Number(m[3]);
  if (page < 1 || page > MAX_PAGES) return say(404, 'no such page'), true;
  pageOf(forward, m[1], Number(m[2]), page).then(file => {
    if (!file) return say(404, 'no such page');
    const png = fs.readFileSync(file);
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(png.length), 'cache-control': 'max-age=31536000, immutable' });
    res.end(png);
  }, (e: Error) => { log(`artifact pages: ${e.message}`); say(502, e.message); });
  return true;
}
