// Antigravity's memory. Its CLI (1.5.x) carries a memory of its own, not turned on yet: global/preferences.md, a
// project's MEMORY.md (an index) and topics/<slug>.md, under a memory folder; read here wherever one turns up. What it
// has today: the user's ~/.gemini/GEMINI.md, which it reads in every chat and edits when asked to remember something.
// ref: antigravity:GEMINI.md, antigravity:<file under its memory folder>.
import fs from 'node:fs';
import path from 'node:path';
import { HOME } from '../lib.mjs';
import { headline, inside, markdown, mtime, read } from '../memory-lib.mjs';

const GEMINI = path.join(HOME, '.gemini');
const CANDIDATES = ['antigravity-cli/memory', 'antigravity-cli/memories', 'memory', 'memories'].map(d => path.join(GEMINI, d));
const memDir = () => CANDIDATES.find(d => fs.existsSync(d));

export function list() {
  const out = [];
  const g = path.join(GEMINI, 'GEMINI.md');
  if (fs.existsSync(g)) out.push({ ref: 'antigravity:GEMINI.md', title: 'Global instructions (GEMINI.md)', kind: 'instructions', scope: 'global', updated: mtime(g), path: g });
  const dir = memDir();
  if (dir) for (const rel of markdown(dir, 4)) {
    const file = path.join(dir, rel);
    out.push({ ref: `antigravity:${rel}`, title: headline(read(file) ?? '') || rel, kind: rel.endsWith('preferences.md') ? 'user' : 'topic',
      scope: rel.startsWith('global/') ? 'global' : 'project', updated: mtime(file), path: file });
  }
  return out;
}

export function show(id) {
  const file = id === 'GEMINI.md' ? path.join(GEMINI, 'GEMINI.md') : inside(memDir() ?? path.join(GEMINI, 'memory'), id);
  const t = read(file);
  if (t == null) throw new Error(`no Antigravity memory ${id}`);
  return t;
}
