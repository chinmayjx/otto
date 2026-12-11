// Shared pieces of the app's UI: the native bridge, icons, toasts, bottom sheets, and the viewer's shell and
// zoomable pages (used for artifacts and files alike).

export const app = document.getElementById('app');
export const native = window.CCMNative; // a WebMessageListener only this origin gets (the app's AppWeb)

// Where the services are (config.js; in the Android app, from pairing). No host is written into this code.
const C = window.OTTO_CONFIG || {};
const trim = u => String(u || '').replace(/\/+$/, '');
export const config = {
  hub: trim(C.hub),
  artifacts: trim(C.artifacts),
  publicArtifacts: trim(C.publicArtifacts || C.artifacts),
  panel: trim(C.panel),
  web: trim(C.web),
};

// In the Android app, with a hub that serves them there: a machine's terminal, desktop and status through the app's
// own pipes (PageSockets.kt), never a URL. The app carries the messages; the page sees a WebSocket all the same.
const pipe = C.pipes && window.ottoPipe;
const live = new Map(); // id → AppSocket, or a pending get's resolve
let nextId = 1;
const b64 = buf => { let s = ''; const u = new Uint8Array(buf); for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = s => { const b = atob(s), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u.buffer; };
if (pipe) {
  pipe.postMessage(JSON.stringify({ op: 'reset' }));
  pipe.onmessage = e => {
    if (e.data instanceof ArrayBuffer) return void live.get(new DataView(e.data).getUint32(0))?._message(e.data.slice(4));
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    const s = live.get(m.id);
    if (!s) return;
    if (m.op === 'got') { live.delete(m.id); return s(m); }
    if (m.op === 'open') s._open();
    else if (m.op === 'text') s._message(m.data);
    else if (m.op === 'bin') s._message(unb64(m.b64));
    else if (m.op === 'close') s._closed(m.code, m.reason);
  };
}

/** A WebSocket the app carries (what noVNC and the terminal need of one: send, close, the events and readyState). */
class AppSocket extends EventTarget {
  constructor(path) {
    super();
    this.id = nextId++;
    this.readyState = WebSocket.CONNECTING;
    this.binaryType = 'arraybuffer';
    this.protocol = '';
    this.onopen = this.onmessage = this.onclose = this.onerror = null;
    live.set(this.id, this);
    pipe.postMessage(JSON.stringify({ op: 'open', id: this.id, path }));
  }
  send(data) {
    if (this.readyState !== WebSocket.OPEN) return;
    if (typeof data === 'string') return void pipe.postMessage(JSON.stringify({ op: 'text', id: this.id, data }));
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (!C.pipeBinary) return void pipe.postMessage(JSON.stringify({ op: 'bin', id: this.id, b64: b64(bytes) }));
    const out = new Uint8Array(4 + bytes.length);
    new DataView(out.buffer).setUint32(0, this.id);
    out.set(bytes, 4);
    pipe.postMessage(out.buffer);
  }
  close() {
    if (this.readyState >= WebSocket.CLOSING) return;
    pipe.postMessage(JSON.stringify({ op: 'close', id: this.id }));
    this._closed(1000, '');
  }
  _emit(ev) { this['on' + ev.type]?.call(this, ev); this.dispatchEvent(ev); }
  _open() { this.readyState = WebSocket.OPEN; this._emit(new Event('open')); }
  _message(data) { if (this.readyState === WebSocket.OPEN) this._emit(new MessageEvent('message', { data })); }
  _closed(code, reason) {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    live.delete(this.id);
    this._emit(new CloseEvent('close', { code, reason, wasClean: code === 1000 }));
  }
}

/** A GET the app makes for the page on its pipes: {status, text}. */
const appGet = path => new Promise(resolve => {
  const id = nextId++;
  live.set(id, resolve);
  pipe.postMessage(JSON.stringify({ op: 'get', id, path }));
});

/** A POST the app makes for the page on its pipes: {status, text}. */
const appPost = (path, body) => new Promise(resolve => {
  const id = nextId++;
  live.set(id, resolve);
  pipe.postMessage(JSON.stringify({ op: 'post', id, path, body }));
});

/**
 * A Mac's lock screen (box/device/src/unlock.ts): {locked, enrolled}, or null when there's none to read (not a Mac, an
 * older otto-device there) or no app to ask (a page in a browser has no fingerprint to offer).
 */
export async function deviceLock(device) {
  if (!pipe) return null;
  const r = await appGet(`/devices/${encodeURIComponent(device)}/desktop/lock`);
  if (r.status !== 200) return null;
  try { return JSON.parse(r.text); } catch { return null; }
}

/**
 * A machine's desktop windows (box/device/src/windows.ts): {platform, windows: [{id, app, title, active, maximized}],
 * active, can, note?}, or {error} when they can't be read (an older otto-device there, no app to ask).
 */
export async function deviceWindows(device) {
  if (!pipe) return { error: 'no app to ask' };
  const r = await appGet(`/devices/${encodeURIComponent(device)}/desktop/windows`);
  if (r.status !== 200) return { error: r.status === 404 ? "this machine's Otto is too old to list its windows" : (r.text || `the hub said ${r.status}`).trim() };
  try { return JSON.parse(r.text); } catch { return { error: 'not an answer' }; }
}

/** The apps installed on its desktop, to start one: {apps: [{id, name, also?}]} or {error}. */
export async function deviceApps(device) {
  if (!pipe) return { error: 'no app to ask' };
  const r = await appGet(`/devices/${encodeURIComponent(device)}/desktop/apps`);
  if (r.status !== 200) return { error: r.status === 404 ? "this machine's Otto is too old to list its apps" : (r.text || `the hub said ${r.status}`).trim() };
  try { return JSON.parse(r.text); } catch { return { error: 'not an answer' }; }
}

/** A window brought to the front, maximized or closed: {status, text}. */
export const deviceWindow = (device, op, id) => appPost(`/devices/${encodeURIComponent(device)}/desktop/windows`, JSON.stringify({ op, id }));

/** Unlocks it: the app asks for the owner's fingerprint and sends the signed answer. {status, text}; 499: cancelled. */
export const deviceUnlock = device => new Promise(resolve => {
  const id = nextId++;
  live.set(id, resolve);
  pipe.postMessage(JSON.stringify({ op: 'unlock', id, device }));
});

// STUN: each end's address as the internet sees it, for a direct path. No relay of our own: without a direct path the
// stream goes through the hub, as before.
const STUN = ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'];

/**
 * A direct (WebRTC) path to a machine's component (the desktop): {channel, pc} once its data channel is open, or
 * {why} when none could be made in time (the caller then goes through the hub). The offer goes to the machine
 * through the hub (POST /devices/<name>/rtc), which answers with its own candidates; the stream itself then goes
 * straight between this phone and the machine, encrypted end to end.
 */
export async function deviceRtc(device, what, timeoutMs = 5000) {
  if (typeof RTCPeerConnection === 'undefined') return { why: "this browser can't make direct connections" };
  const pc = new RTCPeerConnection({ iceServers: [{ urls: STUN }] });
  const fail = why => { try { pc.close(); } catch {} return { why }; };
  try {
    const channel = pc.createDataChannel(what, { ordered: true });
    channel.binaryType = 'arraybuffer';
    await pc.setLocalDescription(await pc.createOffer());
    await new Promise(resolve => { // the candidates in the offer (no trickle): STUN answers in well under a second
      if (pc.iceGatheringState === 'complete') return resolve();
      pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') resolve(); });
      setTimeout(resolve, 2000);
    });
    const path = `/devices/${encodeURIComponent(device)}/rtc`, body = JSON.stringify({ sdp: pc.localDescription.sdp, what });
    const r = pipe ? await appPost(path, body)
      : await fetch(deviceUrl(device, 'rtc'), { method: 'POST', body, headers: { 'content-type': 'text/plain' } }) // a simple request: no CORS preflight
        .then(async x => ({ status: x.status, text: await x.text() }), e => ({ status: 0, text: e.message }));
    if (r.status !== 200) return fail(r.status === 501 ? `${device} can't make direct connections yet (update its otto-device)` : String(r.text).trim() || `the hub said ${r.status}`);
    await pc.setRemoteDescription({ type: 'answer', sdp: JSON.parse(r.text).sdp });
    const opened = await new Promise(resolve => {
      if (channel.readyState === 'open') return resolve(true);
      channel.addEventListener('open', () => resolve(true));
      pc.addEventListener('connectionstatechange', () => { if (pc.connectionState === 'failed') resolve(false); });
      setTimeout(() => resolve(false), timeoutMs);
    });
    return opened ? { channel, pc } : fail('no direct path between this phone and ' + device);
  } catch (e) {
    return fail(e.message || String(e));
  }
}

/** The round trip on a direct path, in ms (WebRTC's own measure of the path in use), and the kind of path. */
export async function rtcPath(pc) {
  const stats = await pc.getStats();
  let pair = null;
  stats.forEach(s => { if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s; });
  if (!pair) return null;
  const local = stats.get(pair.localCandidateId), remote = stats.get(pair.remoteCandidateId);
  const lan = local?.candidateType === 'host' && remote?.candidateType === 'host';
  return { rtt: pair.currentRoundTripTime != null ? Math.round(pair.currentRoundTripTime * 1000) : null, lan };
}

/** The round trip through the hub to a machine (its status, asked for and answered), in ms; null when it fails. */
export async function hubRoundTrip(device) {
  const t = performance.now();
  const r = pipe ? await appGet(`/devices/${encodeURIComponent(device)}/status`)
    : await fetch(deviceUrl(device, 'status'), { cache: 'no-store' }).then(x => ({ status: x.status }), () => ({ status: 0 }));
  return r.status === 200 ? Math.round(performance.now() - t) : null;
}

/** A machine's terminal or desktop: a WebSocket, through the app's pipes when it has them. */
export const deviceSocket = (device, what) => pipe
  ? new AppSocket(`/devices/${encodeURIComponent(device)}/${what}`)
  : new WebSocket(deviceUrl(device, what, true));

/** A machine's component on the hub's devices web address: ('lenovo', 'terminal') → wss://<hub>/devices/lenovo/terminal. */
export const deviceUrl = (device, what, ws = false) =>
  `${ws ? config.web.replace(/^http/, 'ws') : config.web}/devices/${encodeURIComponent(device)}/${what}`;

/** Why a machine's component can't be reached, from the hub ("lenovo is offline (last seen 2h ago)"), or null. */
export async function whyNot(device) {
  try {
    if (pipe) {
      const r = await appGet(`/devices/${encodeURIComponent(device)}/status`);
      return r.status === 200 || r.status === 0 ? null : String(r.text).trim();
    }
    const r = await fetch(deviceUrl(device, 'status'), { cache: 'no-store' });
    return r.ok ? null : (await r.text()).trim();
  } catch { return null; }
}
export const send = (op, data = {}) => native?.postMessage(JSON.stringify({ op, ...data }));
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

const ICON = {
  back: '<path d="M15 18 9 12l6-6"/>',
  home: '<path d="M4 10.5 12 4l8 6.5V19a1 1 0 0 1-1 1h-4.5v-6h-5v6H5a1 1 0 0 1-1-1z"/>',
  download: '<path d="M12 4v11m-5-5 5 5 5-5M5 20h14"/>',
  more: '<circle cx="12" cy="5" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="12" cy="19" r="1"/>',
  latest: '<path d="M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  share: '<circle cx="16.5" cy="6" r="2"/><circle cx="7.5" cy="12" r="2"/><circle cx="16.5" cy="18" r="2"/><path d="m9.2 11 5.6-3.9m-5.6 5.8 5.6 3.9"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  open: '<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3m-8 0 1 13h8l1-13"/>',
  lock: '<rect x="5" y="11" width="14" height="9" rx="1.5"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  folder: '<path d="M3.5 7A2 2 0 0 1 5.5 5h3.6l2 2h7.4a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>',
  file: '<path d="M7 3h7l5 5v11a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"/><path d="M14 3v5h5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  up: '<path d="M12 19V5m-6 6 6-6 6 6"/>',
  home: '<path d="M4 10.5 12 4l8 6.5V19a1 1 0 0 1-1 1h-4.5v-6h-5v6H5a1 1 0 0 1-1-1z"/>',
  eye: '<path d="M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="1.5"/><path d="M16 8V5.5A1.5 1.5 0 0 0 14.5 4h-9A1.5 1.5 0 0 0 4 5.5v9A1.5 1.5 0 0 0 5.5 16H8"/>',
};
export const icon = k => `<svg class="i" viewBox="0 0 24 24">${ICON[k]}</svg>`;

export function ago(t) {
  const m = (Date.now() / 1000 - t) / 60;
  if (m < 60) return `${Math.max(1, m | 0)}m ago`;
  if (m < 1440) return `${m / 60 | 0}h ago`;
  if (m < 1440 * 30) return `${m / 1440 | 0}d ago`;
  return new Date(t * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

export const size = n => n == null ? '' : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`
  : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(1)} GB`;

let toastTimer;
export function toast(text) {
  const t = document.getElementById('toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), Math.max(2200, text.length * 60)); // long ones (errors) stay to be read
}

export async function copy(text, done) {
  try {
    await navigator.clipboard.writeText(text);
    toast(done);
  } catch {
    toast('Couldn\'t copy');
  }
}

/** A bottom sheet; onClick(act, button) for its [data-act] rows; onDismiss when it goes away without one. */
export function sheet(html, onClick, onDismiss) {
  const scrim = document.createElement('div');
  const box = document.createElement('div');
  scrim.className = 'scrim';
  box.className = 'sheet';
  box.innerHTML = '<div class="grab"></div>' + html;
  document.body.append(scrim, box);
  requestAnimationFrame(() => { scrim.classList.add('open'); box.classList.add('open'); });
  const dismiss = () => {
    scrim.classList.remove('open');
    box.classList.remove('open');
    setTimeout(() => { scrim.remove(); box.remove(); }, 250);
  };
  scrim.onclick = () => { dismiss(); onDismiss?.(); };
  box.onclick = e => { const b = e.target.closest('[data-act]'); if (b) { dismiss(); onClick(b.dataset.act, b); } };
}

/** A confirmation as a bottom sheet; resolves true if the action was chosen. */
export function ask(title, sub, action, cls = 'danger') {
  return new Promise(resolve => {
    let chosen = false;
    sheet(`<h4>${esc(title)}</h4><p class="ask">${esc(sub)}</p><div class="ask-btns">
      <button class="btn" data-act="cancel">Cancel</button><button class="btn ${cls}" data-act="ok">${esc(action)}</button></div>`,
    act => { chosen = act === 'ok'; resolve(chosen); }, () => { if (!chosen) resolve(false); });
  });
}

export const row = (act, ic, title, sub, cls = '') =>
  `<button class="row ${cls}" data-act="${esc(act)}"><span class="ic">${ic}</span><div><b>${esc(title)}</b>${sub ? `<small>${esc(sub)}</small>` : ''}</div></button>`;

/** The viewer leaves (the overlay closes; in a plain browser, history goes back). */
export function close(fallback) {
  if (native) send('close');
  else if (history.length > 1) history.back();
  else location.hash = fallback;
}

/**
 * The viewer's frame: one bar (back, title, an optional label button, download, ⋮) over .wrap.
 * on: {close, label, download, more}; returns .wrap.
 */
export function viewerShell(title, label, on) {
  app.className = 'viewer';
  app.innerHTML = `<div class="bar">
      <button class="icon-btn" data-act="close" aria-label="Artifacts home">${icon('home')}</button>
      <div class="vt"><b></b><button data-act="label"></button></div>
      <button class="icon-btn" data-act="download" aria-label="Download" ${on.download ? '' : 'hidden'}>${icon('download')}</button>
      <button class="icon-btn" data-act="more" aria-label="More" ${on.more ? '' : 'hidden'}>${icon('more')}</button>
    </div><div class="wrap"><p class="empty">Loading…</p></div>`;
  app.querySelector('.vt b').textContent = title;
  app.querySelector('[data-act=label]').textContent = label || '';
  app.querySelector('.bar').onclick = e => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act && on[act]) on[act]();
  };
  return app.querySelector('.wrap');
}

/** Pages ([[w, h], ...] with urlOf(n)) or a single image, zoomable; returns the cleanup. */
export function showPages(wrap, sizes, urlOf) {
  const imgs = sizes.map(([w, h], i) => `<img src="${esc(urlOf(i + 1))}" ${w ? `style="aspect-ratio:${w}/${h}"` : ''} alt="" ${i > 2 ? 'loading="lazy"' : ''}>`).join('');
  wrap.innerHTML = `<div class="pages"><div class="pages-in">${imgs}</div></div><div class="pager"></div><div class="zoom" hidden></div>`;
  return zoomable(wrap);
}

// Pinch (and ctrl + wheel) zoom, double tap for 2.5x. The pages are SVGs, so after each gesture the browser
// draws them again at the new size, sharp. During the gesture only a GPU transform changes, once per frame.
function zoomable(wrap) {
  const scroller = wrap.querySelector('.pages'), inner = wrap.querySelector('.pages-in');
  const pager = wrap.querySelector('.pager'), label = wrap.querySelector('.zoom');
  const imgs = [...inner.querySelectorAll('img')];
  const MIN = 1, MAX = 5;
  const clamp = z => Math.min(MAX, Math.max(MIN, z));
  let zoom = 1, pinch = null, frame = 0, lastTap = 0;

  const local = (x, y) => { const r = scroller.getBoundingClientRect(); return [x - r.left, y - r.top]; };
  const showZoom = z => { label.hidden = z < 1.05; label.textContent = `${Math.round(z * 100)}%`; };

  // Keeps content point (ox, oy) (in px at the old zoom) at screen point (cx, cy).
  function commit(z, ox, oy, cx, cy) {
    const s = z / zoom;
    zoom = z;
    inner.style.transform = '';
    inner.style.width = `${z * 100}%`;
    scroller.scrollLeft = ox * s - cx;
    scroller.scrollTop = oy * s - cy;
    showZoom(z);
    page();
  }

  function onStart(e) {
    if (e.touches.length === 2) {
      const [a, b] = e.touches;
      const [cx, cy] = local((a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2);
      pinch = { d: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), ox: scroller.scrollLeft + cx, oy: scroller.scrollTop + cy, cx, cy, s: 1 };
      lastTap = 0;
    } else if (e.touches.length === 1) {
      const now = Date.now();
      if (now - lastTap < 300) {
        const [cx, cy] = local(e.touches[0].clientX, e.touches[0].clientY);
        commit(zoom > 1.2 ? 1 : 2.5, scroller.scrollLeft + cx, scroller.scrollTop + cy, cx, cy);
        e.preventDefault();
        lastTap = 0;
      } else lastTap = now;
    }
  }
  function onMove(e) {
    if (!pinch || e.touches.length !== 2) return;
    e.preventDefault();
    const [a, b] = e.touches;
    pinch.s = clamp(zoom * Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) / pinch.d) / zoom;
    [pinch.cx2, pinch.cy2] = local((a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2);
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (!pinch) return;
      const { s, ox, oy, cx2, cy2 } = pinch;
      // Content point (ox, oy) follows the fingers: translate + scale about the layer's top left.
      inner.style.transform = `translate(${cx2 + scroller.scrollLeft - s * ox}px, ${cy2 + scroller.scrollTop - s * oy}px) scale(${s})`;
      showZoom(zoom * s);
    });
  }
  function onEnd(e) {
    if (!pinch || e.touches.length >= 2) return;
    const p = pinch;
    pinch = null;
    cancelAnimationFrame(frame);
    frame = 0;
    commit(zoom * p.s, p.ox, p.oy, p.cx2 ?? p.cx, p.cy2 ?? p.cy);
  }
  function onWheel(e) {
    if (!e.ctrlKey) return;
    e.preventDefault();
    const [cx, cy] = local(e.clientX, e.clientY);
    commit(clamp(zoom * Math.exp(-e.deltaY / 200)), scroller.scrollLeft + cx, scroller.scrollTop + cy, cx, cy);
  }

  // "3 / 12": the page at the top quarter of the view.
  let paged = 0;
  function page() {
    if (imgs.length < 2) { pager.hidden = true; return; }
    if (paged) return;
    paged = requestAnimationFrame(() => {
      paged = 0;
      const line = scroller.getBoundingClientRect().top + scroller.clientHeight / 4;
      const n = imgs.findIndex(i => i.getBoundingClientRect().bottom > line) + 1 || imgs.length;
      pager.textContent = `${n} / ${imgs.length}`;
    });
  }

  scroller.addEventListener('touchstart', onStart, { passive: false });
  scroller.addEventListener('touchmove', onMove, { passive: false });
  scroller.addEventListener('touchend', onEnd);
  scroller.addEventListener('touchcancel', onEnd);
  scroller.addEventListener('wheel', onWheel, { passive: false });
  scroller.addEventListener('scroll', page, { passive: true });
  page();
  return () => cancelAnimationFrame(frame);
}

// --- Text and Markdown, in the file viewer and the artifact viewer ---------------------------------------------

/** Markdown, rendered here (vendor/marked.esm.js). It may hold any HTML: shown in a frame with no scripts and no access to this page. */
export async function showMarkdown(wrap, text) {
  const { marked } = await import('./vendor/marked.esm.js');
  const frame = document.createElement('iframe');
  frame.className = 'live doc';
  frame.sandbox = 'allow-popups';
  frame.srcdoc = `<!doctype html><meta name="viewport" content="width=device-width"><base target="_blank"><style>${DOC_CSS}</style><article>${marked.parse(text)}</article>`;
  wrap.replaceChildren(frame);
}

/** Plain text or code, highlighted by the file name's extension when it's a language highlight.js knows. */
export function showText(wrap, text, name, note = '') {
  wrap.innerHTML = `<div class="scroll">${note ? `<p class="note">${esc(note)}</p>` : ''}<pre class="code"><code></code></pre></div>`;
  const code = wrap.querySelector('code');
  code.textContent = text;
  const e = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
  if (text.length < 400_000) highlight(code, e);
}

const LANG = { py: 'python', js: 'javascript', mjs: 'javascript', ts: 'typescript', tsx: 'typescript', jsx: 'javascript', sh: 'bash',
  yml: 'yaml', rs: 'rust', kt: 'kotlin', rb: 'ruby', h: 'c', hpp: 'cpp', cc: 'cpp', md: 'markdown' };

async function highlight(node, e) {
  try {
    const { default: hljs } = await import('./vendor/highlight.min.js');
    const lang = LANG[e] || e;
    if (!lang || !hljs.getLanguage(lang)) return; // unknown: plain text rather than a wrong guess
    node.className = `language-${lang}`;
    hljs.highlightElement(node);
  } catch { /* plain text */ }
}

const DOC_CSS = `
  :root { color-scheme: dark; }
  body { margin: 0; background: #000; color: #edeef0; font: 15px/1.6 system-ui, Roboto, sans-serif; }
  article { padding: 4px 16px 40px; overflow-wrap: anywhere; }
  a { color: #c3b8f7; }
  h1, h2, h3 { line-height: 1.3; margin: 1.2em 0 .5em; }
  h1 { font-size: 1.5em; } h2 { font-size: 1.25em; } h3 { font-size: 1.1em; }
  code { font: 13px/1.5 ui-monospace, Menlo, monospace; background: #17171a; padding: 1px 4px; border-radius: 3px; }
  pre { background: #17171a; padding: 10px 12px; border-radius: 4px; overflow-x: auto; }
  pre code { padding: 0; background: none; }
  table { border-collapse: collapse; display: block; overflow-x: auto; }
  th, td { border: 1px solid #2e2e33; padding: 4px 8px; }
  blockquote { margin: 0; padding-left: 12px; border-left: 3px solid #2e2e33; color: #8e949c; }
  img { max-width: 100%; }
`;
