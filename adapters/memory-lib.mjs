// What the memory readers share (adapters/<agent>/memory.mjs). Each agent keeps its memory its own way; a reader lists
// it as envelopes, the same few fields for every agent, and shows a memory's text as the agent wrote it:
//
//   { ref, title, kind?, scope: 'global' | 'project', project?, updated, path? }
//
// ref: '<agent>:<the agent's own id>' (a file under its memory folder, a row), so show(ref) finds that one memory.
// project: the project's git remote (the same repo on another machine has another path), else its folder.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** A markdown file's frontmatter (flat keys, and metadata: one level down), and the text after it. */
export function frontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  let under = null;
  for (const line of m[1].split('\n')) {
    const kv = /^(\s*)([\w-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const [, indent, k, v] = kv;
    const val = v.replace(/^["']|["']$/g, '').replace(/\\"/g, '"');
    if (!indent) { if (v === '') { under = k; meta[k] = {}; } else { under = null; meta[k] = val; } }
    else if (under) meta[under][k] = val;
  }
  return { meta, body: text.slice(m[0].length) };
}

/** A file's first heading, else its first line. */
export function headline(text) {
  const h = /^#{1,3}\s+(.+)$/m.exec(text);
  return (h ? h[1] : String(text).trim().split('\n')[0] || '').trim().slice(0, 120);
}

const remotes = new Map();
/** A folder's project: its git remote (normalised: host/owner/repo), else the folder itself. */
export function projectOf(dir) {
  if (!dir) return undefined;
  if (remotes.has(dir)) return remotes.get(dir);
  let p = dir;
  try {
    const url = execFileSync('git', ['-C', dir, 'remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim();
    if (url) p = url.replace(/^(https?:\/\/|ssh:\/\/)?(git@)?/, '').replace(/:(?!\d)/, '/').replace(/\.git$/, '');
  } catch {}
  remotes.set(dir, p);
  return p;
}

export const mtime = f => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
export const read = f => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };

/** The .md files under dir (relative paths), at most depth deep. */
export function markdown(dir, depth = 3) {
  const out = [];
  const walk = (d, rel, n) => {
    let es = [];
    try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of es) {
      if (e.isDirectory() && n > 0) walk(path.join(d, e.name), path.join(rel, e.name), n - 1);
      else if (e.isFile() && e.name.endsWith('.md')) out.push(path.join(rel, e.name));
    }
  };
  walk(dir, '', depth);
  return out;
}

/** A path that must stay inside root (a ref's id comes from outside). */
export function inside(root, rel) {
  const f = path.resolve(root, rel);
  if (f !== root && !f.startsWith(root + path.sep)) throw new Error(`not a memory: ${rel}`);
  return f;
}
