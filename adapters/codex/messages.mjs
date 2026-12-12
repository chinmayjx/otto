// A line of a Codex transcript (a rollout file) as `messages` items (adapters/transcript.mjs has the schema).
// Tolerant: a line it doesn't know gives nothing.
//
// What Codex writes: "response_item" lines are the conversation as the model sees it: a message (the user's, Codex's,
// or the instructions it was given), its reasoning (encrypted, with a summary at most), a tool call (…_call, with a
// call_id) and its output (…_call_output); "event_msg" lines mark turns (task_started, task_complete, turn_aborted)
// and repeat the items for Codex's own apps, which aren't read here.
import { passedOn, summaryOf } from '../transcript.mjs';

const texts = c => (typeof c === 'string' ? c : Array.isArray(c) ? c.map(b => (typeof b?.text === 'string' ? b.text : b?.type && !/text/.test(b.type) ? `[${b.type}]` : '')).filter(Boolean).join('\n') : '');

export function convert(e) {
  const at = Date.parse(e.timestamp ?? '') || 0, p = e.payload;
  if (!p) return [];
  if (e.type === 'event_msg') {
    if (p.type === 'turn_aborted') return [{ at, type: 'note', kind: 'interrupted', text: p.reason === 'interrupted' ? 'Interrupted by the user' : `Turn stopped (${p.reason ?? 'aborted'})` }];
    return [];
  }
  if (e.type !== 'response_item') return [];
  if (p.type === 'message') {
    if (p.role === 'assistant') {
      const text = texts(p.content);
      return text.trim() ? [{ at, type: 'assistant', text, ...(p.phase === 'final_answer' ? { final: true } : {}) }] : [];
    }
    if (p.role !== 'user') return [];
    // The user's words only: not the instructions and context Codex is given as user messages
    const kinds = p.internal_chat_message_metadata_passthrough?.content_item_kinds;
    const blocks = (Array.isArray(p.content) ? p.content : []).filter((b, i) => !Array.isArray(kinds) || kinds[i] == null || /^user\./.test(kinds[i]));
    const text = texts(blocks);
    if (!text.trim() || /^\s*(<|# AGENTS\.md instructions)/.test(text)) return [];
    const o = passedOn(text);
    if (o) return [{ at, type: 'user', ...o }];
    return [{ at, type: 'user', from: /^\[From Otto: /.test(text) ? 'otto' : 'user', text }];
  }
  if (p.type === 'reasoning') {
    const text = texts(p.summary);
    return text.trim() ? [{ at, type: 'thinking', text }] : [];
  }
  if (p.type === 'compaction') return [{ at, type: 'note', kind: 'compacted', text: 'Earlier conversation was summarised' }];
  if (typeof p.type === 'string' && p.type.endsWith('_call_output')) {
    const out = typeof p.output === 'object' && p.output && !Array.isArray(p.output) ? p.output.content ?? p.output.output ?? '' : p.output;
    return [{ at, type: 'tool_result', call: p.call_id, output: texts(out) }];
  }
  if (typeof p.type === 'string' && p.type.endsWith('_call')) {
    let input = p.input ?? p.arguments ?? p.action ?? {};
    if (typeof input === 'string' && /^\s*\{/.test(input)) { try { input = JSON.parse(input); } catch {} }
    // Codex's own tool is a script that runs commands: the command it runs says more than the script's first line
    const cmd = typeof input === 'string' ? /\bcmd\s*:\s*(["'`])([\s\S]*?)\1/.exec(input)?.[2] ?? /\)\(\s*(["'`])([\s\S]*?)\1/.exec(input)?.[2] : null;
    const summary = summaryOf(cmd?.trim() ? cmd : input);
    return [{ at, type: 'tool_call', call: p.call_id ?? p.id, name: p.name ?? p.type.replace(/_call$/, ''), ...(summary ? { summary } : {}), input }];
  }
  return [];
}
