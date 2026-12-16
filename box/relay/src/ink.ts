// Ink: Otto's chats on a Kindle. Plain pages for an e-ink browser (old WebKit: ES5, no animation, nothing modern),
// served by the hub for every machine and every agent: the chat list, and one chat with a box to answer in.
//
// Where: [ink] name = "ink" puts them at ink.<domain> on the listener the machines' exposed ports are served on
// (expose.ts: the hub answers that name itself, behind the same login, and no machine can take it); or a listener of
// their own, [ink] port, for an edge that sends a hostname there. Either way X-Otto-User must be set (the login's
// check), unless [ink] require_user = false on a dev hub.
//
//   GET  /[?p=N]                          the chats of every machine, newest first, 10 a page, with page numbers
//   GET  /c/<machine>/<agent>/<id>        one chat, paged like a book (ink/chat.js)
//   GET  /api/list?p=N&stamp=S            {same: 1} while nothing changed since S, else {stamp, html}: the list's rows
//   GET  /api/chat/<machine>/<agent>/<id>?after=C&state=S   {same: 1} while nothing was said since cursor C and the
//                                         chat's state is still S; else {items: [{id, html}], cursor, state, line, …}.
//                                         No after: the last few (older: a cursor for before=); before=C: the page
//                                         before
//   POST /api/chat/<machine>/<agent>/<id>/send   {text}: the user's words, typed on the Kindle, into the chat
//   GET  /ink.css, /chat.js
//
// Battery first: no WebSocket. The Kindle asks every few seconds and is told "same" in a few bytes, so it redraws (and
// its radio wakes for more than a moment) only when something changed. The list comes from the lists the machines
// already keep the hub told of while someone watches (live.ts): a Kindle on the list page is such a watcher, for a
// little longer than its next poll. A chat's messages come from its machine (GET /sessions/messages, docs/messages.md),
// dumbed down here: what was said, and one line for each tool called.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Devices } from './devices.js';
import type { Dictations } from './dictation.js';
import type { LiveChats } from './live.js';

export interface InkConfig {
  /** [ink] name: the pages at <name>.<the exposed names' domain>, on that listener (expose.ts), with no port of their own. */
  name: string | null;
  port: number | null;
  host: string;
  requireUser: boolean;
}

const ASSETS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../ink');
const PER_PAGE = 10;
const OPENING = 30; // items asked for when a chat opens, and per "Earlier messages"
/** How long a list poll keeps the machines watching: a little over the Kindle's slowest poll. */
const HOLD_MS = 75_000;
/** Artifacts in the list; the largest one opened (characters). */
const ARTS = 40, MAX_DOC = 2_000_000;
/** PDF and office pages shown as images: at most this many, this wide (the Kindle's text column; box/device/src/pages.ts). */
const MAX_PAGES = 80, PAGE_W = 718;
const VERSION = '15';

const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const attr = (s: unknown) => esc(s).replace(/"/g, '&quot;');

// ---- Markdown, as much as agents' replies use ------------------------------------------------------------------

/** Escaped text with **bold**, `code`, [links](…) and bare https:// links. */
function inline(text: string): string {
  // HTML a doc writes itself: <a href> becomes a Markdown link (so only http and #links survive), comments and
  // empty <a id> targets go (the block level keeps those targets); anything else stays escaped, as text
  let t = esc(text.replace(/<!--.*?-->/g, '').replace(/<a\s+(?:id|name)="[^"]*"\s*><\/a>/gi, '')
    .replace(/<a\s+[^>]*?href="([^"]*)"[^>]*>([^<\]\n]*)<\/a>/gi, (_m, url, label) => `[${label}](${url})`));
  const kept: string[] = [];
  const keep = (piece: string) => { kept.push(piece); return `\u0000${kept.length - 1}\u0000`; };
  const a = (url: string, label: string) => (/^(https?:\/\/|#[^\s"<>]+$)/.test(url) ? `<a href="${url.replace(/"/g, '&quot;')}">${label}</a>` : `<u>${label}</u>`);
  t = t.replace(/`([^`\n]+)`/g, (_m, c) => keep(`<code>${c}</code>`));
  t = t.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (_m, label, url) => keep(a(url, label)));
  t = t.replace(/https?:\/\/[^\s<>"')\]]+/g, m => keep(a(m, m)));
  t = t.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
  return t.replace(/\u0000(\d+)\u0000/g, (_m, i) => kept[Number(i)]);
}

const TABLE_COLS = 4; // wider tables don't fit the Kindle's column: one card per row instead

function table(rows: string[][], header: boolean): string {
  if (!rows.length) return '';
  const cols = Math.max(...rows.map(r => r.length));
  const full = rows.map(r => [...r, ...Array(cols - r.length).fill('')]);
  const head = header ? full[0] : null, body = header ? full.slice(1) : full;
  if (cols <= TABLE_COLS) {
    const th = head ? `<tr>${head.map(c => `<th>${inline(c)}</th>`).join('')}</tr>` : '';
    return `<table class="md">${th}${body.map(r => `<tr>${r.map(c => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</table>`;
  }
  return body.map(r => `<p class="rowcard"><b>${inline(r[0])}</b>${r.slice(1).map((c, j) => (c ? `<br>${head?.[j + 1] ? inline(head[j + 1]) + ': ' : ''}${inline(c)}` : '')).join('')}</p>`).join('');
}

/** A heading's anchor as GitHub makes it: plain text, lower case, punctuation gone, spaces as dashes. */
export const slug = (h: string) => h.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').toLowerCase()
  .replace(/[^\p{L}\p{N}\s_-]/gu, '').trim().replace(/\s/g, '-');

/** Paragraphs, bullets, numbered lists, headings, code blocks, tables (cards when too wide). Everything escaped first. */
export function markdown(text: string): string {
  const out: string[] = [], seen = new Map<string, number>(), lines = text.replace(/\r/g, '').split('\n');
  let para: string[] = [];
  let items: { ind: number, kind: string, text: string }[] = [];
  const flushPara = () => { if (para.length) out.push(`<p>${para.map(inline).join('<br>')}</p>`); para = []; };
  // A list, nested as it was indented: a deeper item opens a list inside the one before it
  const flushList = () => {
    if (!items.length) return;
    let h = '';
    const open: { ind: number, kind: string }[] = [];
    for (const it of items) {
      while (open.length > 1 && it.ind < open[open.length - 1].ind) h += `</li></${open.pop()!.kind}>`;
      const top = open[open.length - 1];
      if (!top || it.ind > top.ind) { open.push({ ind: it.ind, kind: it.kind }); h += `<${it.kind}>`; } else {
        h += '</li>';
        if (top.kind !== it.kind) { h += `</${top.kind}><${it.kind}>`; top.kind = it.kind; }
      }
      h += `<li>${inline(it.text)}`;
    }
    while (open.length) h += `</li></${open.pop()!.kind}>`;
    out.push(h);
    items = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i], s = line.trim();
    let m: RegExpExecArray | null;
    if (s.startsWith('<!--')) { // a comment, over as many lines as it takes: nothing shown
      for (; i < lines.length && !lines[i].includes('-->'); i++);
      continue;
    }
    if ((m = /^<a\s+(?:id|name)="([^"]+)"\s*><\/a>$/i.exec(s))) { // a doc's own jump target
      flushPara(); flushList();
      out.push(`<span data-a="${esc(m[1].toLowerCase())}"></span>`);
      continue;
    }
    if (s.startsWith('```')) {
      flushPara(); flushList();
      const block: string[] = [];
      for (i++; i < lines.length && !lines[i].trim().startsWith('```'); i++) block.push(lines[i]);
      out.push(`<pre>${esc(block.join('\n'))}</pre>`);
    } else if (!s) { flushPara(); flushList(); } else if (s.startsWith('|')) {
      flushPara(); flushList();
      const rows: string[][] = [];
      let header = false;
      for (; i < lines.length && lines[i].trim().startsWith('|'); i++) {
        const r = lines[i].trim();
        if (/^[|\s:-]+$/.test(r)) header = rows.length === 1; // the rule under the first row makes it a header
        else rows.push(r.replace(/\\\|/g, '\u0001').replace(/^\||\|$/g, '').split('|').map(c => c.trim().replace(/\u0001/g, '|')));
      }
      i--;
      out.push(table(rows, header));
    } else if (/^#{1,6}\s/.test(s)) {
      flushPara(); flushList();
      const h = s.replace(/^#+/, '').trim();
      // data-a, not id (a heading named "text" would clash with the page's own ids): the doc's #links find it
      let a = slug(h);
      const n = seen.get(a) || 0;
      seen.set(a, n + 1);
      if (n) a += '-' + n;
      out.push(`<p data-a="${esc(a)}"><b>${inline(h)}</b></p>`);
    } else if (/^[-*]\s/.test(s) || /^\d+[.)]\s/.test(s)) {
      flushPara();
      const k = /^[-*]/.test(s) ? 'ul' : 'ol';
      const ind = (/^\s*/.exec(line)![0]).replace(/\t/g, '    ').length;
      items.push({ ind, kind: k, text: s.replace(/^([-*]|\d+[.)])\s+/, '') });
    } else if (items.length && line.startsWith(' ')) items[items.length - 1].text += ' ' + s;
    else { flushList(); para.push(s); }
  }
  flushPara(); flushList();
  return out.join('');
}

// ---- A chat's items, for the Kindle --------------------------------------------------------------------------

/** An item as the Kindle shows it: what was said in full, a tool call as one line; results and thinking not at all. */
export function itemHtml(it: any): string | null {
  switch (it.type) {
    case 'user': {
      if (it.from === 'otto') return `<div class="tool">&rsaquo; Otto &middot; ${esc(String(it.text).replace(/^\[From Otto: |\]$/g, '').slice(0, 140))}</div>`;
      const who = it.from === 'chat' ? `<p class="who">From ${esc(it.by || 'another chat')}</p>` : '';
      return `<div class="msg me">${who}${markdown(String(it.text ?? ''))}</div>`;
    }
    case 'assistant': return `<div class="msg">${markdown(String(it.text ?? ''))}</div>`;
    case 'tool_call': {
      const name = String(it.name ?? 'tool').replace(/^mcp__/, '').split('__').pop();
      return `<div class="tool">&rsaquo; ${esc(name)}${it.summary ? ` &middot; ${esc(String(it.summary).slice(0, 90))}` : ''}</div>`;
    }
    case 'note': return `<div class="tool">&mdash; ${esc(it.text ?? it.kind)}</div>`;
    default: return null;
  }
}

const tokens = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

/** The line under a chat's name: its model, effort and how full its context is. */
function modelLine(m: any): string {
  const ctx = m.context ? `${tokens(m.context.used)}${m.context.window ? ` of ${tokens(m.context.window)}` : ''}` : '';
  return [String(m.model ?? '').replace(/^claude-/, ''), m.effort, ctx].filter(Boolean).join(' · ');
}

// ---- Pages -----------------------------------------------------------------------------------------------------

function page(title: string, body: string, script = ''): string {
  return `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, user-scalable=no">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>
<link rel="stylesheet" href="/ink.css?v=${VERSION}">
</head><body>
${body}
${script}
</body></html>`;
}

function ago(ms: number): string {
  const m = Math.max(0, Math.floor((Date.now() - ms) / 60_000));
  return m < 1 ? 'now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.floor(m / 60)} h ago` : `${Math.floor(m / 1440)} d ago`;
}

const AGENT: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' };
/** A chat's name, as the app's Chats shows it: the one it was given, else what it's about. */
const titleOf = (s: any) => s.name || s.title || '';
/**
 * A chat's address, taken apart: /c/… (its page) or /api/chat/… (its data, /send, /stop). The id arrives as the
 * list wrote it (chatPath: percent-encoded, so a T3 Code chat's "mcp:…" is "mcp%3A…") or plain.
 */
export function chatRoute(pathname: string): RegExpMatchArray | null {
  let p: string;
  try { p = decodeURIComponent(pathname); } catch { return null; }
  return p.match(/^\/(api\/chat|c)\/([\w.-]{1,64})\/([\w.-]{1,64})\/([\w.:-]{1,200})(\/send|\/stop)?$/);
}

const chatPath = (machine: string, s: { agent: string; id: string }) => `/c/${encodeURIComponent(machine)}/${encodeURIComponent(s.agent)}/${encodeURIComponent(s.id)}`;

export class Ink {
  /** dictations: the mic beside the reply box (dictation.ts); without it the pages have none. */
  constructor(private config: InkConfig, private devices: Devices, private live: LiveChats, private log = console.log, private dictations: Dictations | null = null) {}

  /** One request for the pages (from their own listener, or the exposed names' one: expose.ts site()). */
  handle = (req: http.IncomingMessage, res: http.ServerResponse) => {
    this.serve(req, res).catch(e => {
      this.log(`ink: ${e.message ?? e}`);
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`${e.message ?? e}\n`);
    });
  };

  listen(): http.Server | null {
    if (!this.config.port) return null;
    const server = http.createServer(this.handle);
    server.listen(this.config.port, this.config.host, () => this.log(`ink: the Kindle pages on ${this.config.host}:${this.config.port}`));
    return server;
  }

  /** Every machine's chats in one list, newest first, each with its machine; and the lists' stamp. */
  /** A GET of the artifact hub, through the machine that forwards it (its [device.forward.artifacts]), as the Kindle. */
  private artMachine(): string | null {
    return this.devices.list().find(x => x.state === 'online' && ((x.info as any)?.serves ?? []).includes('artifacts'))?.name ?? null;
  }

  private async artHub(p: string): Promise<{ status: number; body: any }> {
    const d = this.artMachine();
    if (!d) return { status: 503, body: 'the artifact hub is not reachable (no machine forwards it)' };
    return this.devices.request(d, 'GET', `/fwd/artifacts${p}`, undefined, 30_000, { 'x-otto-from': 'kindle' });
  }

  private async arts() {
    const r = await this.artHub(`/api/artifacts?limit=${ARTS}`);
    if (r.status !== 200 || !Array.isArray(r.body)) throw new Error(`artifacts: ${typeof r.body === 'string' ? r.body.trim() : r.status}`);
    return r.body.map((a: any) => ({ id: String(a.artifact_id), title: String(a.title ?? ''), label: String(a.label ?? a.type ?? ''), ago: ago((a.updated ?? 0) * 1000) }));
  }

  /** An artifact's title and readable HTML: Markdown and text as the chat shows them, images, PDF and office pages as images; other kinds a note. */
  private async artifact(id: string, n?: string): Promise<{ title: string; html: string } | null> {
    const r = await this.artHub(`/api/artifacts/${id}/versions/${n ?? 'latest'}`);
    if (r.status === 404) return null;
    if (r.status !== 200 || typeof r.body !== 'object') throw new Error(`artifact: ${typeof r.body === 'string' ? r.body.trim() : r.status}`);
    const v = r.body;
    const head = `<h1 class="title">${esc(v.title)}</h1><p class="note">${esc(v.type)} &middot; v${esc(v.version)}</p>`;
    if (v.kind === 'image') return { title: v.title, html: head + `<img class="pg" src="/artimg/${id}/${Number(v.version)}" alt="">` };
    if (v.kind === 'pdf' || v.kind === 'office') {
      const pages: [number, number][] = Array.isArray(v.pages) ? v.pages.slice(0, MAX_PAGES) : [];
      if (!pages.length) return { title: v.title, html: head + '<p class="note">Its pages aren\'t ready yet. Try again in a minute.</p>' };
      const imgs = pages.map(([w, h], i) => `<img class="pg" src="/artpg/${id}/${Number(v.version)}/${i + 1}.png" width="${PAGE_W}" height="${Math.round(PAGE_W * h / w)}" alt="Page ${i + 1}">`).join('');
      const more = v.pages.length - pages.length;
      return { title: v.title, html: head + imgs + (more > 0 ? `<p class="note">${more} more pages not shown.</p>` : '') };
    }
    if (v.kind !== 'markdown' && v.kind !== 'text') {
      return { title: v.title, html: head + '<p class="note">Only Markdown, text, images, PDFs and office files open on the Kindle for now.</p>' };
    }
    const f = await this.artHub(`/a/${id}/v${v.version}/file`);
    if (f.status !== 200) return { title: v.title, html: head + `<p class="note">Couldn't load it (${f.status}).</p>` };
    const text = typeof f.body === 'string' ? f.body : JSON.stringify(f.body, null, 2);
    if (text.length > MAX_DOC) return { title: v.title, html: head + '<p class="note">Too big to open here.</p>' };
    return { title: v.title, html: head + (v.kind === 'markdown' ? markdown(text) : `<pre>${esc(text)}</pre>`) };
  }

  private async chats(): Promise<{ stamp: string; rows: any[]; offline: string[] }> {
    if (this.live.hold('ink', 50, HOLD_MS)) {
      // The watch just started: the machines' lists are on their way. Wait for them, a few seconds at most.
      const expected = () => this.devices.list().filter(d => d.state === 'online' && ((d.info as any)?.serves ?? ['sessions']).includes('sessions')).map(d => d.name);
      for (let i = 0; i < 40 && !expected().every(n => this.live.has(n)); i++) await new Promise(r => setTimeout(r, 100));
    }
    const { stamp, machines } = this.live.lists();
    const label = new Map(this.devices.list().map(d => [d.name, String((d.info as any)?.label || d.name)]));
    const rows = machines.flatMap(m => m.sessions.map(s => ({ ...s, machine: m.name, machineLabel: label.get(m.name) ?? m.name })))
      .sort((a: any, b: any) => (b.lastActive ?? 0) - (a.lastActive ?? 0));
    return { stamp, rows, offline: this.devices.list().filter(d => d.state !== 'online').map(d => label.get(d.name) ?? d.name) };
  }

  /** The list's rows for page p (from 1), and its page numbers. */
  private listHtml(rows: any[], offline: string[], p: number): string {
    const pages = Math.max(1, Math.ceil(rows.length / PER_PAGE)), at = Math.min(Math.max(1, p), pages);
    const out = rows.slice((at - 1) * PER_PAGE, at * PER_PAGE).map(s => {
      const state = s.state === 'busy' ? '<span class="state">WORKING</span>' : '';
      const title = titleOf(s) || '(untitled)';
      const folder = s.cwd ? String(s.cwd).replace(/^\/(?:home|Users)\/[^/]+/, '~') : '';
      const meta = [s.machineLabel, s.agentLabel ?? AGENT[s.agent] ?? s.agent, folder, ago(s.lastActive ?? 0)].filter(Boolean).join(' · ');
      return `<a class="chat" href="${attr(chatPath(s.machine, s))}">${state}<div class="name">${esc(title)}</div><div class="meta">${esc(meta)}</div></a>`;
    });
    if (!rows.length) out.push('<div class="chat"><div class="last">No chats yet. The machines may still be answering: this page checks again by itself.</div></div>');
    if (pages > 1) {
      // Page numbers, like a search engine's results: all of them when few, else the ones around this page
      const nums: string[] = [];
      for (let n = 1; n <= pages; n++) {
        if (pages > 9 && n !== 1 && n !== pages && Math.abs(n - at) > 2) { if (nums[nums.length - 1] !== '<span>&hellip;</span>') nums.push('<span>&hellip;</span>'); continue; }
        nums.push(n === at ? `<b>${n}</b>` : `<a href="/?p=${n}">${n}</a>`);
      }
      out.push(`<div class="pages">${at > 1 ? `<a href="/?p=${at - 1}">&lsaquo; Newer</a>` : ''}${nums.join('')}${at < pages ? `<a href="/?p=${at + 1}">Older &rsaquo;</a>` : ''}</div>`);
    }
    if (offline.length) out.push(`<div class="chat"><div class="meta">Offline: ${esc(offline.join(', '))}</div></div>`);
    return out.join('\n');
  }

  /** The chat as the kept lists have it (its name), if they do. */
  private row(machine: string, agent: string, id: string): any | null {
    return this.live.lists().machines.find(m => m.name === machine)?.sessions.find(s => s.agent === agent && s.id === id) ?? null;
  }

  private async serve(req: http.IncomingMessage, res: http.ServerResponse) {
    const u = new URL(req.url ?? '/', 'http://x');
    const send = (code: number, body: string | object, type = 'text/html') => {
      const text = typeof body === 'string' ? body : JSON.stringify(body);
      res.writeHead(code, { 'content-type': `${typeof body === 'string' ? type : 'application/json'}; charset=utf-8`, 'cache-control': 'no-store' });
      res.end(text);
    };
    if (this.config.requireUser && !req.headers['x-otto-user']) return send(403, 'not signed in\n', 'text/plain');
    if (req.method === 'GET' && (u.pathname === '/ink.css' || u.pathname === '/chat.js')) {
      res.writeHead(200, { 'content-type': `${u.pathname.endsWith('.css') ? 'text/css' : 'application/javascript'}; charset=utf-8`, 'cache-control': 'max-age=86400' });
      return void res.end(fs.readFileSync(path.join(ASSETS, u.pathname.slice(1))));
    }
    if (req.method === 'GET' && u.pathname === '/') {
      const p = Number(u.searchParams.get('p')) || 1;
      const { stamp, rows, offline } = await this.chats();
      // One page for both panes (chat.js): the list shown, the chat pane empty until a chat in it is tapped
      const script = `<script>var CHAT = '', STAMP = ${JSON.stringify(stamp)}, PAGE = ${p};</script>\n<script src="/chat.js?v=${VERSION}"></script>`;
      return send(200, page('Chats', `<div class="list" id="list">${this.listHtml(rows, offline, p)}</div>\n${chatBody(!!this.dictations)}`, script));
    }
    if (req.method === 'GET' && u.pathname === '/api/list') {
      const { stamp, rows, offline } = await this.chats();
      if (stamp === u.searchParams.get('stamp')) return send(200, { same: 1 });
      return send(200, { stamp, html: this.listHtml(rows, offline, Number(u.searchParams.get('p')) || 1) });
    }
    // The mic (dictation.ts): a request made, polled (nothing new: { same: 1 }) and stopped
    const mic = u.pathname.match(/^\/api\/mic(?:\/([\w-]{6,40})(\/stop)?)?$/);
    if (mic) {
      if (!this.dictations) return send(404, 'no dictation on this hub\n', 'text/plain');
      const [, id, stop] = mic;
      if (req.method === 'POST') {
        if (!req.headers['x-ink']) return send(403, 'not from the Kindle pages\n', 'text/plain');
        if (id && !stop) return send(404, 'not found\n', 'text/plain');
        const d = id ? this.dictations.stop(id) : this.dictations.create();
        return d ? send(200, d) : send(404, 'that dictation is over\n', 'text/plain');
      }
      const d = id && !stop ? this.dictations.get(id) : null;
      if (!d) return send(404, 'that dictation is over\n', 'text/plain');
      return send(200, String(d.version) === u.searchParams.get('v') ? { same: 1 } : d);
    }
    // Artifacts (the hub's artifact hub, through the machine that forwards it): the newest, and one to read
    if (req.method === 'GET' && u.pathname === '/api/arts') return send(200, { arts: await this.arts() });
    // An image artifact's file, and a PDF's (or office file's) pages as images made on the machine that forwards the hub
    const img = u.pathname.match(/^\/artimg\/([A-Za-z0-9_-]{6,64})\/(\d{1,5})$/);
    const pg = u.pathname.match(/^\/artpg\/([A-Za-z0-9_-]{6,64})\/(\d{1,5})\/(\d{1,3})\.png$/);
    if (req.method === 'GET' && (img || pg)) {
      const d = this.artMachine();
      if (!d) return send(503, 'the artifact hub is not reachable\n', 'text/plain');
      if (img) return this.devices.proxy(d, req, res, `/fwd/artifacts/a/${img[1]}/v${img[2]}/file`, { 'x-otto-from': 'kindle' });
      return this.devices.proxy(d, req, res, `/artifact-pages/${pg![1]}/${pg![2]}/${pg![3]}.png`);
    }
    const art = u.pathname.match(/^\/api\/art\/([A-Za-z0-9_-]{6,64})(?:\/v(\d{1,5}))?$/);
    if (req.method === 'GET' && art) {
      const d = await this.artifact(art[1], art[2]);
      return d ? send(200, d) : send(404, 'no such artifact\n', 'text/plain');
    }
    const c = chatRoute(u.pathname);
    if (!c) return send(404, 'not found\n', 'text/plain');
    const [, kind, machine, agent, id, sending] = c;
    if (kind === 'c') {
      if (req.method !== 'GET' || sending) return send(404, 'not found\n', 'text/plain');
      const script = `<script>var CHAT = ${JSON.stringify(`/api/chat/${machine}/${agent}/${id}`)};</script>\n<script src="/chat.js?v=${VERSION}"></script>`;
      return send(200, page('Chat', `<div class="list" id="list" style="display:none"></div>\n${chatBody(!!this.dictations)}`, script));
    }
    // Stop: the chat's running turn interrupted, the chat kept (the machine's POST /sessions/stop). The user's own, from
    // their Kindle: agents may not stop chats, and the header shows it's these pages asking
    if (sending === '/stop') {
      if (req.method !== 'POST') return send(405, 'POST only\n', 'text/plain');
      if (!req.headers['x-ink']) return send(403, 'not from the Kindle pages\n', 'text/plain');
      const r = await this.devices.request(machine, 'POST', '/sessions/stop', { chat: id, agent, user: 'Kindle' }, 30_000);
      if (r.status === 404 && typeof r.body === 'string' && /not found\s*$/.test(r.body)) return send(501, `${machine}'s Otto can't stop chats yet: update it\n`, 'text/plain');
      if (r.status !== 200) return send(r.status === 503 ? 503 : 502, `${typeof r.body === 'string' ? r.body.trim() : JSON.stringify(r.body)}\n`, 'text/plain');
      this.log(`ink: stop ${machine}/${agent}/${id.slice(0, 16)}: ${r.body.stopped ? 'stopped' : 'nothing running'}`);
      return send(200, { stopped: !!r.body.stopped, detail: r.body.detail ?? '' });
    }
    if (sending) {
      if (req.method !== 'POST') return send(405, 'POST only\n', 'text/plain');
      // A page of another site can't add a header without CORS, which is never allowed here
      if (!req.headers['x-ink']) return send(403, 'not from the Kindle pages\n', 'text/plain');
      let text = '';
      try { text = String(JSON.parse((await read(req)).toString('utf8')).text ?? '').trim(); } catch { return send(400, 'the body is not JSON\n', 'text/plain'); }
      if (!text) return send(400, 'nothing to send\n', 'text/plain');
      const r = await this.devices.request(machine, 'POST', '/sessions/send', { chat: id, agent, text, user: 'Kindle' }, 70_000);
      if (r.status !== 200) return send(r.status === 503 ? 503 : 502, `${typeof r.body === 'string' ? r.body.trim() : JSON.stringify(r.body)}\n`, 'text/plain');
      this.log(`ink: a message to ${machine}/${agent}/${id.slice(0, 16)} (${r.body.how})`);
      return send(200, { ok: true, how: r.body.how });
    }
    if (req.method !== 'GET') return send(405, 'GET only\n', 'text/plain');
    const q = new URLSearchParams({ chat: id, agent, limit: String(OPENING) });
    const after = u.searchParams.get('after'), before = u.searchParams.get('before');
    if (after) q.set('after', after); else if (before) q.set('before', before);
    const r = await this.devices.request(machine, 'GET', `/sessions/messages?${q}`, undefined, 20_000);
    if (r.status !== 200) return send(r.status === 404 ? 404 : r.status === 503 ? 503 : 502, `${typeof r.body === 'string' ? r.body.trim() : JSON.stringify(r.body)}\n`, 'text/plain');
    const m = r.body;
    const row = this.row(machine, agent, id);
    const title = row ? titleOf(row) || 'Chat' : null;
    if (after && !m.reset && !m.items.length && m.state === u.searchParams.get('state') && (!title || title === u.searchParams.get('title'))) return send(200, { same: 1 });
    const items = (m.items as any[]).map(it => ({ id: it.id, mine: it.type === 'user' && it.from === 'user', html: itemHtml(it) })).filter(it => it.html);
    return send(200, {
      items, state: m.state, line: modelLine(m), ...(title ? { title } : {}),
      ...(m.cursor ? { cursor: m.cursor } : {}), ...(before || !after || m.reset ? { older: m.older ?? null } : {}),
      ...(m.reset ? { reset: true } : {}), ...(m.more ? { more: true } : {}),
    });
  }
}

function read(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let n = 0;
    req.on('data', c => { n += c.length; if (n > 1 << 20) req.destroy(); else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const chatBody = (mic: boolean) => `<div class="page" id="page"><div class="flow" id="flow"><p class="note">Loading&hellip;</p></div></div>
<div class="split" id="split"><div class="bar"><button id="artback">&#8249; Back</button><button id="artx">&#215;</button><button id="arttop">&#8593; Top</button><span id="arttitle"></span></div>
<div class="artpage" id="artpage"><div class="flow" id="artflow"></div></div></div>

<div class="reply" id="reply"><table><tr>
  <td class="box"><textarea id="text" rows="1"></textarea><div id="hint"><b id="hintname">Loading&hellip;</b><span id="hintctx"></span></div><a id="menub" href="/">&#9776;</a><button id="artb"><span class="docicon"></span></button></td>${mic ? '\n  <td class="send mic"><button id="micb">Mic</button></td>' : ''}
  <td class="send"><button id="sendb">Send</button></td>
</tr></table></div>`;

