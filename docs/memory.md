# Memory across agents (POC)

Each agent keeps its own memory, the way its harness does; Otto keeps none of its own. It reads every agent's
memory where it is (`otto memory list|show|search`, on any machine through the hub), and keeps a log of changes so
the agents can keep their memories in step (`otto memory log|changes|synced|status`). The how-to for agents is the
Memory section of `otto help`.

## Readers (adapters/<agent>/memory.mjs)

Every memory is listed as an envelope (`ref, title, kind?, scope: global | project, project?, updated`); its text is
shown as the agent wrote it. `project` is the folder's git remote, so the same repo matches on another machine.

| Agent | Its memory | ref |
|---|---|---|
| Claude Code | `~/.claude/projects/<folder>/memory/*.md` (frontmatter type user/feedback → global, else the project), `~/.claude/CLAUDE.md` | `claude:<folder>/<file>.md`, `claude:CLAUDE.md` |
| Codex | `~/.codex/memories/` (memory_summary.md, MEMORY.md, raw_memories.md, rollout_summaries/) and the stage-one rows in `memories_1.sqlite`, made by its `memories` feature (off by default); `~/.codex/AGENTS.md` unless it's a link to CLAUDE.md | `codex:<file>`, `codex:thread/<id>`, `codex:AGENTS.md` |
| Antigravity | `~/.gemini/GEMINI.md`; its own memory (global/preferences.md, MEMORY.md, topics/<slug>.md) is in the CLI but not turned on in 1.5.x, and is read wherever a memory folder turns up | `antigravity:GEMINI.md`, `antigravity:<file>` |

Claude's Remote Control folders are links (the folder, or its `memory`) to a project's: each memory folder is read
once (on the devbox: 1,755 entries through the links, 174 real memories).

## The log

`~/.config/otto/memory/log.jsonl` on each machine: `{id, at, agent, machine, op: saved | removed, ref, note, title?,
scope?, project?}`, written by `otto memory log --as <agent> --ref <its own ref> "what changed"`. Each agent here keeps
how far it has read each machine's log, and when it last synced, in `synced.json`.

No echo: an agent logs only what it learned itself (the ref must be its own); what it took from another agent's memory
isn't logged again, so a change goes out once and isn't fed back. A forgotten memory is a `removed` entry.

## What the POC checked (devbox, 2026-12-11, Claude Code 2.1.345, Codex 0.172.0, Antigravity 1.5.29)

Each agent was told only to read the Memory section of `otto help` and follow it.

1. Claude saved a user fact (a test codeword) to its memory folder and logged it. Codex and Antigravity saw 1 change.
2. Codex caught up: changes → show the ref → kept it (stated it in its chat) → synced. It didn't log the import.
3. Antigravity caught up: added the line to GEMINI.md, synced, didn't log it.
4. A fresh Antigravity chat, told nothing about Otto, knew the codeword (from GEMINI.md).
5. Antigravity saved a new fact to GEMINI.md and logged it.
6. Claude caught up: a new memory file for it, its own codeword untouched, nothing logged; Antigravity then had nothing
   new (no echo).
7. Claude forgot the codeword (file deleted, `--op removed` logged); Antigravity caught up and removed its line.
8. Codex caught up on both (kept the new fact, dropped the codeword), nothing logged.

Also: the readers on the Lenovo through the dev hub (`--device lenovo`, `--device all`).

## Open

- Codex's own memory: its `memories` feature built nothing from `codex exec` chats here, even with
  `min_rollout_idle_hours=0` (its exec chats may not count; they're not in Otto's Chats list either). So a new Codex
  chat doesn't remember what an earlier one synced. Options: Codex keeps shared facts in its own AGENTS.md (on the
  devbox that's a link to CLAUDE.md, so it would need to be its own file), or check whether the feature runs on
  app-server/TUI chats.
- Antigravity's own memory: when the CLI turns it on, it should become the place it keeps shared facts, not GEMINI.md.
- `codex exec` waits on an open stdin: run it with `</dev/null` from scripts.
- Providers (OpenCode, Infosec): a `memory` verb, later.
- Getting the Memory section to every agent (the instructions block, or a Claude hook at chat start), and when to sync
  (a background subagent; `otto memory status`).
