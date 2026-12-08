// The files component: this machine's files, for the app's Files section, read-only and inside the user's home.
// The same everywhere Node runs (docs/device-components.md). Answers on the device's API, under /files/:
//
//   GET /files/list?path=     {path, parent, home, entries: [{name, dir, size, mtime, kind}]}
//   GET /files/info?path=     {path, name, parent, size, mtime, kind, mime}
//   GET /files/raw?path=[&download=1]   the file itself, with Range requests (video seeks)
//
// path is absolute or ~-relative; anything outside the home (after following links) is refused. Times are seconds.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const HOME = fs.realpathSync(os.homedir());

const KINDS: Record<string, string[]> = {
  pdf: ['.pdf'],
  office: ['.doc', '.docx', '.odt', '.rtf', '.xls', '.xlsx', '.ods', '.ppt', '.pptx', '.odp', '.key', '.pages'],
  image: ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico', '.avif', '.heic'],
  video: ['.mp4', '.webm', '.mov', '.m4v', '.mkv'],
  audio: ['.mp3', '.wav', '.ogg', '.m4a', '.flac', '.aac', '.opus'],
  markdown: ['.md', '.markdown', '.mdx'],
  html: ['.html', '.htm'],
};

const MIME: Record<string, string> = {
  '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.avif': 'image/avif',
  '.heic': 'image/heic', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.m4v': 'video/x-m4v',
  '.mkv': 'video/x-matroska', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4',
  '.flac': 'audio/flac', '.aac': 'audio/aac', '.opus': 'audio/opus', '.md': 'text/markdown', '.html': 'text/html',
  '.htm': 'text/html', '.txt': 'text/plain', '.json': 'application/json', '.csv': 'text/csv', '.zip': 'application/zip',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

class Refused extends Error {}

/** An absolute path inside the home (links followed), or Refused. */
function resolve(raw: string | null): string {
  const given = !raw ? HOME : raw.replace(/^~(?=\/|$)/, HOME);
  let p: string;
  try { p = fs.realpathSync(path.resolve(HOME, given)); } catch { throw Object.assign(new Error(`no such file: ${given}`), { code: 404 }); }
  if (p !== HOME && !p.startsWith(HOME + path.sep)) throw new Refused(`${p} is outside the home folder`);
  return p;
}

const byName = (name: string) => {
  const ext = path.extname(name).toLowerCase();
  for (const [k, exts] of Object.entries(KINDS)) if (exts.includes(ext)) return k;
  return null;
};

/** What a file is, looking inside it when its name doesn't say. */
function kindOf(p: string, st: fs.Stats): string {
  if (st.isDirectory()) return 'dir';
  const k = byName(p);
  if (k) return k;
  let head: Buffer;
  try {
    const fd = fs.openSync(p, 'r');
    head = Buffer.alloc(8192);
    head = head.subarray(0, fs.readSync(fd, head, 0, 8192, 0));
    fs.closeSync(fd);
  } catch { return 'binary'; }
  if (head.includes(0)) return 'binary';
  try { new TextDecoder('utf-8', { fatal: true }).decode(head.subarray(0, Math.max(0, head.length - 4))); } catch { return 'binary'; }
  return 'text';
}

function listing(raw: string | null) {
  const p = resolve(raw);
  const entries = [];
  for (const d of fs.readdirSync(p, { withFileTypes: true })) {
    let st: fs.Stats;
    try { st = fs.statSync(path.join(p, d.name)); } catch { continue; }
    const dir = st.isDirectory();
    // Content sniffing only when a file is opened: a listing stays fast in big folders.
    entries.push({ name: d.name, dir, size: dir ? null : st.size, mtime: Math.floor(st.mtimeMs / 1000), kind: dir ? 'dir' : byName(d.name) ?? 'file' });
  }
  entries.sort((a, b) => Number(a.dir === false) - Number(b.dir === false) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  return { path: p, parent: p === HOME ? null : path.dirname(p), home: HOME, entries };
}

function info(raw: string | null) {
  const p = resolve(raw);
  const st = fs.statSync(p);
  return { path: p, name: path.basename(p), parent: path.dirname(p), size: st.size, mtime: Math.floor(st.mtimeMs / 1000), kind: kindOf(p, st), mime: mimeOf(p) };
}

const mimeOf = (p: string) => MIME[path.extname(p).toLowerCase()] ?? 'application/octet-stream';

function raw(req: http.IncomingMessage, res: http.ServerResponse, u: URL) {
  const p = resolve(u.searchParams.get('path'));
  const st = fs.statSync(p);
  if (!st.isFile()) throw Object.assign(new Error('not a file'), { code: 400 });
  const headers: Record<string, string> = { 'content-type': mimeOf(p), 'accept-ranges': 'bytes', 'cache-control': 'no-cache', 'last-modified': st.mtime.toUTCString() };
  if (u.searchParams.get('download')) headers['content-disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(p))}`;
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
  let start = 0, end = st.size - 1, code = 200;
  if (range && st.size > 0) {
    if (range[1]) { start = Number(range[1]); if (range[2]) end = Math.min(Number(range[2]), end); }
    else if (range[2]) start = Math.max(0, st.size - Number(range[2]));
    if (start > end || start >= st.size) {
      res.writeHead(416, { 'content-range': `bytes */${st.size}` });
      return void res.end();
    }
    code = 206;
    headers['content-range'] = `bytes ${start}-${end}/${st.size}`;
  }
  headers['content-length'] = String(st.size === 0 ? 0 : end - start + 1);
  res.writeHead(code, headers);
  if (req.method === 'HEAD' || st.size === 0) return void res.end();
  const stream = fs.createReadStream(p, { start, end });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

/** Answers /files/… on the device's API; false for any other path. */
export function serveFiles(req: http.IncomingMessage, res: http.ServerResponse): boolean {
  const u = new URL(req.url ?? '/', 'http://x');
  const m = u.pathname.match(/^\/files\/(list|info|raw)$/);
  if (!m) return false;
  const send = (code: number, body: unknown) => {
    res.writeHead(code, { 'content-type': typeof body === 'string' ? 'text/plain' : 'application/json', 'cache-control': 'no-store' });
    res.end(typeof body === 'string' ? body + '\n' : JSON.stringify(body));
  };
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, 'GET only'), true;
  try {
    if (m[1] === 'list') send(200, listing(u.searchParams.get('path')));
    else if (m[1] === 'info') send(200, info(u.searchParams.get('path')));
    else raw(req, res, u);
  } catch (e: any) {
    send(e instanceof Refused ? 403 : typeof e.code === 'number' ? e.code : e.code === 'ENOENT' ? 404 : e.code === 'EACCES' ? 403 : 500, String(e.message ?? e));
  }
  return true;
}
