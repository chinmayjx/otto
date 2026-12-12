// A line of a Claude Code transcript as `messages` items (adapters/transcript.mjs has the schema). Tolerant: a line
// or a block it doesn't know gives nothing, so a new kind of line in a later Claude Code never breaks a reader.
//
// What Claude Code writes: a "user" line is the user's own words (origin.kind human), another session's message
// through the peer inbox (peer; Claude Code wraps it in its own note about peers), a harness note (a background task
// finished, an interruption) or a tool's result; an "assistant" line is one block of Claude's answer (text, thinking,
// a tool call); a message typed while Claude worked is a queued_command attachment.
import { passedOn, summaryOf } from '../transcript.mjs';

const PEER = /^Another Claude session sent a message:\n/;
const PEER_END = /\n\nThis came from another Claude session\b[\s\S]*$/;

/** Words said to Claude, as an item: the user's own, or a chat's that Otto passed on (its header says whose). */
function said(text, at, peer) {
  let t = String(text);
  if (peer) t = t.replace(PEER, '').replace(PEER_END, '');
  const p = passedOn(t);
  if (p) return [{ at, type: 'user', ...p }];
  if (/^\[From Otto: /.test(t)) return [{ at, type: 'user', from: 'otto', text: t }];
  if (/^\s*</.test(t)) return []; // a command's echo, a reminder: the harness's, not said
  return [{ at, type: 'user', from: peer ? 'chat' : 'user', text: t }];
}

/** A tool result's content as text: its text blocks, with a word for what isn't text. */
function resultText(c) {
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c.map(b => (typeof b?.text === 'string' ? b.text : b?.type ? `[${b.type}]` : '')).filter(Boolean).join('\n');
}

export function convert(e) {
  if (e.isSidechain) return [];
  const at = Date.parse(e.timestamp ?? '') || 0;
  if (e.type === 'assistant') {
    const out = [];
    for (const b of Array.isArray(e.message?.content) ? e.message.content : []) {
      if (b?.type === 'text' && b.text?.trim()) out.push({ at, type: 'assistant', text: b.text, ...(e.message.stop_reason === 'end_turn' ? { final: true } : {}) });
      else if (b?.type === 'thinking' && b.thinking?.trim()) out.push({ at, type: 'thinking', text: b.thinking });
      else if (b?.type === 'tool_use') {
        const summary = summaryOf(b.input);
        out.push({ at, type: 'tool_call', call: b.id, name: b.name, ...(summary ? { summary } : {}), input: b.input ?? {} });
      }
    }
    return out;
  }
  if (e.type === 'user') {
    const c = e.message?.content;
    if (e.isCompactSummary) return [];
    if (Array.isArray(c)) {
      const out = [];
      for (const b of c) {
        if (b?.type === 'tool_result') out.push({ at, type: 'tool_result', call: b.tool_use_id, output: resultText(b.content), ...(b.is_error ? { error: true } : {}) });
        else if (b?.type === 'text' && /^\[Request interrupted/.test(b.text ?? '')) out.push({ at, type: 'note', kind: 'interrupted', text: 'Interrupted by the user' });
        else if (b?.type === 'text' && b.text?.trim() && !e.isMeta) out.push(...said(b.text, at, e.origin?.kind === 'peer'));
        else if (b?.type === 'image') out.push({ at, type: 'user', from: 'user', text: '[image]' });
      }
      return out;
    }
    if (typeof c !== 'string' || !c.trim()) return [];
    const kind = e.origin?.kind;
    if (kind === 'task-notification') {
      const summary = /<summary>([\s\S]*?)<\/summary>/.exec(c)?.[1]?.trim();
      return [{ at, type: 'note', kind: 'task', text: summary || 'A background task finished' }];
    }
    if (kind === 'peer') return said(c, at, true);
    if (e.isMeta) return [];
    return said(c, at, false);
  }
  if (e.type === 'attachment' && e.attachment?.type === 'queued_command' && typeof e.attachment.prompt === 'string') {
    return said(e.attachment.prompt, at, e.attachment.origin?.kind === 'peer' || PEER.test(e.attachment.prompt));
  }
  if (e.type === 'system' && e.subtype === 'compact_boundary') return [{ at, type: 'note', kind: 'compacted', text: 'Earlier conversation was summarised' }];
  return [];
}
