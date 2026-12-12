// A line of an Antigravity transcript as `messages` items (adapters/transcript.mjs has the schema). Tolerant: a line
// it doesn't know gives nothing.
//
// What Antigravity writes (brain/<conversation>/.system_generated/logs/transcript_full.jsonl, a line per step as it
// happens): USER_INPUT (the user's words inside <USER_REQUEST>, then context the model is given), PLANNER_RESPONSE
// (the model's turn: content, thinking, tool_calls, and the tokens it used), GENERIC (a tool's result: the step right
// after its call, so the step's number names the call), SYSTEM_MESSAGE (what the system tells the model: a message
// from another chat, a background task finishing, notices) and ERROR_MESSAGE.
import { passedOn, summaryOf } from '../transcript.mjs';

export function convert(e) {
  const at = Date.parse(e.created_at ?? '') || 0, step = e.step_index;
  const text = typeof e.content === 'string' ? e.content : '';
  if (e.type === 'USER_INPUT') {
    const said = /^<USER_REQUEST>\n([\s\S]*?)\n<\/USER_REQUEST>/.exec(text)?.[1] ?? text;
    if (!said.trim()) return [];
    return [{ at, type: 'user', ...(passedOn(said) ?? { from: /^\[From Otto: /.test(said) ? 'otto' : 'user', text: said }) }];
  }
  if (e.type === 'PLANNER_RESPONSE') {
    const out = [];
    if (typeof e.thinking === 'string' && e.thinking.trim()) out.push({ at, type: 'thinking', text: e.thinking.trim() });
    const calls = Array.isArray(e.tool_calls) ? e.tool_calls : [];
    if (text.trim()) out.push({ at, type: 'assistant', text, ...(calls.length || e.status !== 'DONE' ? {} : { final: true }) });
    calls.forEach((c, i) => {
      const { toolSummary, ...input } = c.args && typeof c.args === 'object' ? c.args : {};
      // Its arguments are named Like This (CommandLine, Path, Query): the command or file says most, then its own summary
      const lower = Object.fromEntries(Object.entries(input).map(([k, v]) => [k.toLowerCase(), v]));
      const summary = summaryOf(typeof lower.commandline === 'string' ? lower.commandline : lower) ?? summaryOf(toolSummary);
      out.push({ at, type: 'tool_call', call: String(step + 1 + i), name: c.name ?? 'tool', ...(summary ? { summary } : {}), input });
    });
    if (e.status === 'CANCELED') out.push({ at, type: 'note', kind: 'interrupted', text: 'Stopped before it finished' });
    return out;
  }
  if (e.type === 'GENERIC') {
    // A background command's first report (still running) isn't its result: that comes as a system message
    const output = text.replace(/^Created At: .*\n(?:Completed At: .*\n)?/, '') + (Array.isArray(e.media) && e.media.length ? `\n[${e.media.map(m => m.mime_type ?? 'file').join(', ')}]` : '');
    return [{ at, type: 'tool_result', call: String(step), output, ...(e.status === 'ERROR' ? { error: true } : {}) }];
  }
  if (e.type === 'SYSTEM_MESSAGE') {
    const m = /<SYSTEM_MESSAGE>\n\[Message\] timestamp=\S+ sender=(\S+) priority=\S+ content=([\s\S]*?)\n<\/SYSTEM_MESSAGE>/.exec(text);
    if (!m) return [];
    const [, sender, said] = m;
    if (sender !== 'system') return [{ at, type: 'note', kind: 'task', text: said.split('\n').slice(0, 3).join(' ').replace(/[0-9a-f-]{36}\//g, '').slice(0, 200) }];
    if (/^\[Notice\]/.test(said)) return [];
    // A message into the chat (Otto's send, or Antigravity's own chat-to-chat messaging)
    return [{ at, type: 'user', ...(passedOn(said) ?? { from: /^\[From Otto: /.test(said) ? 'otto' : 'chat', text: said }) }];
  }
  if (e.type === 'ERROR_MESSAGE') return e.error ? [{ at, type: 'note', kind: 'error', text: String(e.error).slice(0, 300) }] : [];
  return [];
}
