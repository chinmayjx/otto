# Messages: reading a chat through Otto

`otto sessions messages <chat>` and a device's `GET /sessions/messages` give what was said in a chat, in one shape for
every agent. It's a high-level view for weak clients (the Kindle site) and for agents reading each other's chats, not
a full chat UI. Each agent's adapter reads the transcript the agent itself keeps (`adapters/<agent>/messages.mjs`
turns a line into items; `adapters/transcript.mjs` pages and cuts), and skips whatever it doesn't know, so a new kind
of line in a later version of an agent gives nothing rather than an error.

| Agent | History from |
| --- | --- |
| Claude Code | `~/.claude/projects/<folder>/<session>.jsonl` |
| Codex | its rollout file (`~/.codex/sessions/…`, by the thread's row in `state_5.sqlite`) |
| Antigravity | `~/.gemini/antigravity-cli/brain/<conversation>/.system_generated/logs/transcript_full.jsonl`, a line per step; a tool result is the step after its call; messages from other chats arrive as system messages. Model and tokens from the last model step (no effort, no window) |
| a provider | its `messages` verb (`cli/src/providers.ts`); without one, none |

## A page

```json
{
  "state": "working",
  "model": "claude-fable-5-2", "effort": "medium", "context": { "used": 105070 },
  "items": [
    { "id": "28aee.0", "at": 1797072424623, "type": "user", "from": "chat", "by": "otto bot", "text": "Actually, I saw one problem. …" },
    { "id": "28j2s.0", "at": 1797072428685, "type": "tool_call", "call": "toolu_011a…", "name": "Bash",
      "summary": "Find where Ink reads a chat's model, context and effort",
      "input": { "command": "cd ~/code/… && grep -n …", "description": "Find where Ink reads …" } },
    { "id": "28ku1.0", "at": 1797072428733, "type": "tool_result", "call": "toolu_011a…", "output": "ink/dictate.py:37:…", "cut": 522 },
    { "id": "287di.0", "at": 1797072073866, "type": "assistant", "text": "The Otto Ink chat is started …", "final": true }
  ],
  "cursor": "3601ed6e-28vdk",
  "older": "3601ed6e-27z32"
}
```

- `state`: `working` (a turn is running), `idle`, `waiting` (on the user, where the agent says so), `not running`.
- `model`, `effort`, `context` (`used` and, where the agent writes it, `window`, in tokens): as of the agent's last
  answer, read on the machine.
- `items`, oldest first. Every item has `id` (unique in the chat, stable), `at` (ms) and `type`:
  - `user`: `text`, and `from`: `user` (the user's own words; `via` says where they typed them when it wasn't the
    agent's own app: "Kindle"), `chat` (another chat's, passed on by Otto or the agent's
    own messaging; `by` names it when its header does) or `otto` (Otto's reminders).
  - `assistant`: `text`; `final: true` on the answer that ends a turn.
  - `thinking`: `text`, when the agent keeps it readable (often it doesn't).
  - `tool_call`: `call` (its id), `name`, `summary` (one line, when the input says what it's for) and `input`.
  - `tool_result`: `call` (the call it answers), `output` (text), `error: true` when it failed.
  - `note`: `kind` (`interrupted`, `compacted`, `task`) and `text`.
  - Anything else: skip it. New types may come.
- Tool inputs and outputs are cut to 300 characters (`cut`: how long the whole was); `full=1` / `--full` gives all.
- Items are append-only: one that was given never changes. A tool's result is its own item, so a turn in progress
  shows as it grows, a block at a time: text, the call, then its result.

## Paging

- No cursor: the last `limit` items (20; a transcript line's items are never split, so it can be a few more).
- `before=<older>`: the page before; `older` is `null` at the start of the chat.
- `after=<cursor>`: only what was written since, with a new `cursor` (`more: true` when there's more than `limit`
  of it). This is the poll: with nothing new it reads no transcript and answers `{state, …, items: [], cursor}`.
- Cursors are opaque and the adapter's own. One that isn't this chat's transcript any more gives the last page with
  `reset: true`: drop what you had.

## Where

- `otto sessions messages [--device D] [--agent A] <id|name> [--limit N] [--before C | --after C] [--full] [--json]`
- A device: `GET /sessions/messages?chat=…[&agent=A][&limit=N][&before=C|&after=C][&full=1]`. With `agent`, `chat` is the
  id the chat is listed under and nothing is listed for it: what a poller should send. Without, `chat` is an id, a
  name or a title, and the answer says which chat it took (`chat`).
- The hub: `GET /devices/<name>/sessions/messages?…`, passed to the device.
