// Claude Code's memory: ~/.claude/projects/<folder>/memory/*.md, one memory a file (frontmatter: name, description,
// metadata.type user | feedback | project | reference), MEMORY.md its index; and the user's ~/.claude/CLAUDE.md.
// ref: claude:<folder>/<file>, claude:CLAUDE.md.
import fs from 'node:fs';
import path from 'node:path';
import { HOME } from '../lib.mjs';
import { frontmatter, headline, inside, mtime, projectOf, read } from '../memory-lib.mjs';

const DIR = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude'));
const PROJECTS = path.join(DIR, 'projects');
const GLOBAL = new Set(['user', 'feedback']);

/** The folder a project's chats ran in: the cwd in one of its transcripts (the folder's name loses its dashes). */
function cwdOf(folder) {
  const d = path.join(PROJECTS, folder);
  let files = [];
  try { files = fs.readdirSync(d).filter(f => f.endsWith('.jsonl')); } catch {}
  for (const f of files.slice(0, 5)) {
    const t = read(path.join(d, f));
    const m = t && /"cwd":"((?:[^"\\]|\\.)*)"/.exec(t.slice(0, 200_000));
    if (m) return JSON.parse(`"${m[1]}"`);
  }
  return undefined;
}

export function list() {
  const out = [];
  const g = path.join(DIR, 'CLAUDE.md');
  if (fs.existsSync(g)) out.push({ ref: 'claude:CLAUDE.md', title: 'Global instructions (CLAUDE.md)', kind: 'instructions', scope: 'global', updated: mtime(g), path: g });
  let folders = [];
  try { folders = fs.readdirSync(PROJECTS); } catch {}
  const seen = new Set();
  for (const folder of folders) {
    // A Remote Control server's folder (or its memory folder) can be a link to a project's: read each memory folder once
    try { if (fs.lstatSync(path.join(PROJECTS, folder)).isSymbolicLink()) continue; } catch { continue; }
    const mem = path.join(PROJECTS, folder, 'memory');
    let real;
    try { real = fs.realpathSync(mem); } catch { continue; }
    if (seen.has(real) || real !== mem) continue; // a link: the folder it points at is read as itself
    seen.add(real);
    let files = [];
    try { files = fs.readdirSync(mem).filter(f => f.endsWith('.md') && f !== 'MEMORY.md'); } catch { continue; }
    if (!files.length) continue;
    const cwd = cwdOf(folder);
    const project = projectOf(cwd) ?? folder;
    for (const f of files) {
      const file = path.join(mem, f);
      const { meta, body } = frontmatter(read(file) ?? '');
      const kind = meta.metadata?.type ?? meta.type;
      out.push({
        ref: `claude:${folder}/${f}`, title: meta.description || meta.name || headline(body), kind,
        scope: GLOBAL.has(kind) ? 'global' : 'project', project, updated: mtime(file), path: file,
      });
    }
  }
  return out;
}

export function show(id) {
  const file = id === 'CLAUDE.md' ? path.join(DIR, 'CLAUDE.md') : inside(PROJECTS, id.includes('/memory/') ? id : id.replace('/', '/memory/'));
  const t = read(file);
  if (t == null) throw new Error(`no Claude memory ${id}`);
  return t;
}
