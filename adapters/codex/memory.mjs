// Codex's memory (the memories feature, off unless [features] memories = true): ~/.codex/memories/ holds what its
// background passes made from past chats: memory_summary.md (the highest-signal file), MEMORY.md (task groups),
// raw_memories.md and rollout_summaries/*.md; before a merge pass, each chat's raw memory is a row in
// memories_1.sqlite (stage1_outputs). And the user's ~/.codex/AGENTS.md, unless it's Claude's CLAUDE.md (a link).
// ref: codex:<file under memories/>, codex:thread/<id>, codex:AGENTS.md.
import fs from 'node:fs';
import path from 'node:path';
import { HOME } from '../lib.mjs';
import { headline, inside, markdown, mtime, read } from '../memory-lib.mjs';

const DIR = process.env.CODEX_HOME || path.join(HOME, '.codex');
const MEM = path.join(DIR, 'memories');
const DB = path.join(DIR, 'memories_1.sqlite');

function rows() {
  if (!fs.existsSync(DB)) return [];
  try {
    process.removeAllListeners('warning');
    const { DatabaseSync } = globalThis.process.getBuiltinModule('node:sqlite');
    const db = new DatabaseSync(DB, { readOnly: true });
    try { return db.prepare('select thread_id, raw_memory, rollout_summary, rollout_slug, source_updated_at, generated_at from stage1_outputs').all(); }
    finally { db.close(); }
  } catch { return []; }
}

function agentsFile() {
  const f = path.join(DIR, 'AGENTS.md');
  if (!fs.existsSync(f)) return null;
  // The same file as Claude's (a link): Claude's reader lists it
  try { if (fs.realpathSync(f) === fs.realpathSync(path.join(HOME, '.claude', 'CLAUDE.md'))) return null; } catch {}
  return f;
}

export function list() {
  const out = [];
  const a = agentsFile();
  if (a) out.push({ ref: 'codex:AGENTS.md', title: 'Global instructions (AGENTS.md)', kind: 'instructions', scope: 'global', updated: mtime(a), path: a });
  for (const rel of markdown(MEM, 2)) {
    const file = path.join(MEM, rel);
    const t = read(file) ?? '';
    out.push({ ref: `codex:${rel}`, title: `${rel}: ${headline(t)}`.slice(0, 120), kind: rel.startsWith('rollout_summaries/') ? 'chat' : 'summary', scope: 'global', updated: mtime(file), path: file });
  }
  for (const r of rows()) {
    const t = String(r.rollout_summary || r.raw_memory || '');
    out.push({ ref: `codex:thread/${r.thread_id}`, title: r.rollout_slug || headline(t), kind: 'chat', scope: 'global', updated: Number(r.source_updated_at || r.generated_at) * (Number(r.source_updated_at) < 1e12 ? 1000 : 1) });
  }
  return out;
}

export function show(id) {
  if (id === 'AGENTS.md') { const a = agentsFile(); const t = a && read(a); if (t == null) throw new Error('no Codex AGENTS.md'); return t; }
  const th = /^thread\/(.+)$/.exec(id);
  if (th) {
    const r = rows().find(x => x.thread_id === th[1]);
    if (!r) throw new Error(`no Codex memory for thread ${th[1]}`);
    return `${r.rollout_summary ?? ''}\n\n${r.raw_memory ?? ''}`.trim();
  }
  const t = read(inside(MEM, id));
  if (t == null) throw new Error(`no Codex memory ${id}`);
  return t;
}
