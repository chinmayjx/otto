// Reading a chat's history from the transcript its agent keeps (a JSONL file that only grows), for `messages`: a page
// of items from the end, older ones before a cursor, and what was written after one. Never the whole file: a
// transcript can be tens of MB, and a poll reads only what's new.
//
// An adapter gives the file and a convert(line object) -> items; this pages, cuts tool inputs and outputs, and makes
// the cursors. An item (docs/messages.md has the schema):
//
//   { id, at, type: 'user', text, from: 'user' | 'chat' | 'otto', by? }
//   { id, at, type: 'assistant', text, final? }
//   { id, at, type: 'thinking', text }
//   { id, at, type: 'tool_call', call, name, summary?, input }
//   { id, at, type: 'tool_result', call, output, error? }
//   { id, at, type: 'note', kind, text }
//
// Items are append-only: one already given never changes, so a tool's result is its own item, naming its call.
//
// A cursor is `<key>-<offset in base 36>`: the key says which file (a chat whose transcript was replaced gets a new
// one, and the reader is told to start over: reset), the offset is a line's start. Opaque to callers.
import crypto from 'node:crypto';
import fs from 'node:fs';

const CHUNK = 256 << 10;
/** A line longer than this (a tool result with a file in it, an image) isn't parsed: nothing said is that long. */
const MAX_LINE = 24 << 20;
/** How far back one page looks for its items before giving what it has (the rest is one more `before` away). */
const MAX_SCAN = 48 << 20;
/** Tool inputs and outputs are cut to this many characters, unless asked for in full. */
export const CUT = 300;

const keyOf = file => crypto.createHash('sha1').update(file).digest('hex').slice(0, 8);
const cursorOf = (file, offset) => `${keyOf(file)}-${offset.toString(36)}`;

/** A cursor's offset in file, or null when it's another file's, or past its end. */
function offsetOf(file, cursor, size) {
  const m = /^([0-9a-f]{8})-([0-9a-z]+)$/.exec(String(cursor ?? ''));
  if (!m || m[1] !== keyOf(file)) return null;
  const n = parseInt(m[2], 36);
  return Number.isSafeInteger(n) && n >= 0 && n <= size ? n : null;
}

/** The whole lines that end before `end`, last first: { start, next (where the following one starts), bytes }. A line with no newline yet isn't one. */
function* linesBack(fd, end) {
  let pos = end, parts = [], held = 0, next = null;
  const take = piece => { if (held <= MAX_LINE) parts.unshift(piece); held += piece.length; };
  const line = start => {
    const l = { start, next, bytes: held > MAX_LINE ? null : parts.length === 1 ? parts[0] : Buffer.concat(parts) };
    return l;
  };
  while (pos > 0) {
    const start = Math.max(0, pos - CHUNK);
    const b = Buffer.alloc(pos - start);
    fs.readSync(fd, b, 0, b.length, start);
    let hi = b.length;
    while (hi > 0) {
      const i = b.lastIndexOf(10, hi - 1);
      if (i < 0) break;
      take(b.subarray(i + 1, hi));
      // What follows this newline is a whole line, when a newline ended it too
      if (next != null && held) yield line(start + i + 1);
      parts = []; held = 0;
      next = start + i + 1;
      hi = i;
    }
    if (hi > 0) take(b.subarray(0, hi));
    pos = start;
  }
  if (next != null && held) yield line(0);
}

/** The whole lines from `from` on, in order: { start, next (where the following one starts), bytes }. */
function* linesOn(fd, from, size) {
  let pos = from, parts = [], held = 0, lineStart = from;
  while (pos < size) {
    const b = Buffer.alloc(Math.min(CHUNK, size - pos));
    const n = fs.readSync(fd, b, 0, b.length, pos);
    if (!n) break;
    let lo = 0;
    for (let i = b.indexOf(10, lo); i >= 0 && i < n; i = b.indexOf(10, lo)) {
      if (held <= MAX_LINE) parts.push(b.subarray(lo, i));
      held += i - lo;
      const bytes = held > MAX_LINE ? null : parts.length === 1 ? parts[0] : Buffer.concat(parts);
      const start = lineStart;
      lineStart = pos + i + 1;
      parts = []; held = 0; lo = i + 1;
      if (bytes?.length) yield { start, next: lineStart, bytes };
    }
    if (lo < n) { if (held <= MAX_LINE) parts.push(b.subarray(lo, n)); held += n - lo; }
    pos += n;
  }
}

function itemsOf(l, convert) {
  if (!l.bytes) return [];
  let e;
  try { e = JSON.parse(l.bytes.toString('utf8')); } catch { return []; }
  let items;
  try { items = convert(e) ?? []; } catch { return []; } // a line this converter doesn't know: skipped
  const base = l.start.toString(36);
  return items.map((it, i) => ({ id: `${base}.${i}`, ...it }));
}

/**
 * A page of file's items. No cursor: the last `limit` or so (a line's items are never split), oldest first. before: the
 * ones before that cursor. after: what was written since that cursor (at most `limit`; more: true when there's more,
 * from the new cursor). Returns { items, cursor (for after: the end of what was read), older (for before: null at the
 * start), more?, reset? (the cursor given wasn't this transcript's: this is its last page instead) }.
 */
export function page(file, convert, { before, after, limit = 20, full = false } = {}) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const max = Math.max(1, Math.min(Number(limit) || 20, 500));
    let reset = false;
    if (after != null) {
      const from = offsetOf(file, after, size);
      if (from == null) reset = true;
      else {
        const items = [];
        let at = from, more = false;
        for (const l of linesOn(fd, from, size)) {
          if (items.length >= max) { more = true; break; }
          items.push(...itemsOf(l, convert));
          at = l.next;
        }
        return { items: cutAll(items, full), cursor: cursorOf(file, at), ...(more ? { more: true } : {}) };
      }
    }
    let end = size;
    if (before != null && !reset) {
      const b = offsetOf(file, before, size);
      if (b == null) reset = true; else end = b;
    }
    const pages = [];
    let count = 0, oldest = 0, newest = null;
    for (const l of linesBack(fd, end)) {
      newest ??= l.next;
      const items = itemsOf(l, convert);
      if (items.length) { pages.unshift(items); count += items.length; }
      if (l.start > 0 && (count >= max || end - l.start > MAX_SCAN)) { oldest = l.start; break; }
    }
    // Where what follows starts: after the last whole line (a line still being written comes with the next read)
    const cursor = before != null && !reset ? undefined : cursorOf(file, newest ?? wholeEnd(fd, size));
    return {
      items: cutAll(pages.flat(), full), ...(cursor ? { cursor } : {}),
      older: oldest ? cursorOf(file, oldest) : null, ...(reset ? { reset: true } : {}),
    };
  } finally { fs.closeSync(fd); }
}

const lastKept = new Map();
/**
 * The newest line of file that has every one of `marks` in it and that pick() takes (its answer; null: look further
 * back), looking back at most 8 MB. Kept while the file is the same size, so a poll that finds nothing new reads nothing.
 */
export function lastLine(file, marks, pick) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size, key = `${file}\0${marks.join('\0')}`, had = lastKept.get(key);
    if (had && had.size === size) return had.value;
    let value = null;
    for (const l of linesBack(fd, size)) {
      if (size - l.start > (8 << 20)) break;
      if (!l.bytes || marks.some(m => !l.bytes.includes(m))) continue;
      try { value = pick(JSON.parse(l.bytes.toString('utf8'))) ?? null; } catch { value = null; }
      if (value != null) break;
    }
    if (lastKept.size > 500) lastKept.clear();
    lastKept.set(key, { size, value });
    return value;
  } finally { fs.closeSync(fd); }
}

/** The end of file's last whole line (0 when it has none yet). */
function wholeEnd(fd, size) {
  for (let pos = size; pos > 0;) {
    const start = Math.max(0, pos - CHUNK), b = Buffer.alloc(pos - start);
    fs.readSync(fd, b, 0, b.length, start);
    const i = b.lastIndexOf(10);
    if (i >= 0) return start + i + 1;
    pos = start;
  }
  return 0;
}

const cutText = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s);

/** A tool's input, cut: a string to CUT; an object's strings each to CUT, and the whole (as JSON) to 4 × CUT. */
function cutInput(input) {
  if (typeof input === 'string') return input.length > CUT ? { input: cutText(input, CUT), cut: input.length } : { input };
  let n = 0;
  const walk = v => {
    if (typeof v === 'string') { if (v.length > CUT) { n += v.length - CUT; return cutText(v, CUT); } return v; }
    if (Array.isArray(v)) { if (v.length > 20) n += 1; return v.slice(0, 20).map(walk); }
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  const small = walk(input), json = JSON.stringify(small) ?? '';
  if (json.length > 4 * CUT) return { input: cutText(json, 4 * CUT), cut: JSON.stringify(input).length };
  return n ? { input: small, cut: JSON.stringify(input).length } : { input };
}

/** Items with their tool inputs and outputs cut (cut: how long the whole was), unless full. */
function cutAll(items, full) {
  if (full) return items;
  return items.map(it => {
    if (it.type === 'tool_call' && it.input != null) return { ...it, ...cutInput(it.input) };
    if (it.type === 'tool_result' && typeof it.output === 'string' && it.output.length > CUT) return { ...it, output: cutText(it.output, CUT), cut: it.output.length };
    return it;
  });
}

/** One line for a tool call, from the first thing in its input that says what it's for. */
export function summaryOf(input) {
  const pick = typeof input === 'string' ? input
    : input && typeof input === 'object' ? ['description', 'command', 'cmd', 'file_path', 'path', 'pattern', 'query', 'url', 'prompt', 'skill', 'subject']
      .map(k => input[k]).find(v => typeof v === 'string' && v.trim()) : null;
  if (typeof pick !== 'string') return undefined;
  const line = pick.trim().split('\n')[0].trim();
  return line ? cutText(line, 120) : undefined;
}

/**
 * The first line of the user's own words when Otto has to pass them on as a message (typed on a Kindle, into an agent
 * with no way in for the user's typing): the agent should take them as the user's, not another chat's.
 */
export const userHeader = client => `[From the user (typed on their ${client}) via Otto]`;

/**
 * A message Otto passed on (otto sessions send, start): who sent it, from its first line, and what was said, as a
 * user item's fields: { from: 'chat', by, text }, or the user's own ({ from: 'user', via, text }: userHeader).
 */
export function passedOn(text) {
  const m = /^\[(?:From|Reply from) ([^\n]*?) via Otto(?:[.,][^\n]*)?\]\s*/.exec(text);
  if (!m) return null;
  const own = /^the user \(typed on their (.+)\)$/.exec(m[1]);
  if (own) return { from: 'user', via: own[1], text: text.slice(m[0].length) };
  return { from: 'chat', by: m[1].replace(/^session /, ''), text: text.slice(m[0].length) };
}
