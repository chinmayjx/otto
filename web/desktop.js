// Desktop: a machine's VNC desktop made for a phone held upright (the second screen's Desktop section).
//
// The desktop is fitted to the screen's height and cropped in width. Below it, a minimap of the whole desktop
// marks the slice in view, like a crop box: drag inside the square to pan (or tap elsewhere on the minimap to bring it
// there), and drag its corner dots to resize it: smaller zooms in further, larger zooms back out. A double tap
// on the minimap puts it back to the default: the desktop's full height. While the phone's keyboard is up the zoom stays and the
// view scrolls instead: to the spot last tapped, or with the scroll pad in the corner.
// The mode button sets the desktop's own resolution (TigerVNC resizes live): Mobile (the default) is portrait,
// twice this screen's free area, shown whole; Desktop is 1600×900, panned with the minimap, or zoomed out to show
// it whole with the zoom button.
// Gestures, as on a phone:
//   tap                      left click
//   one-finger drag          move the view first, while there's more of the desktop that way (Desktop mode, or
//                            zoomed in on the minimap); then scroll (mouse wheel, both directions). Momentum after
//                            a flick, the same way
//   long-press, then drag    hold the left button (select text, drag windows)
//   long-press, release      right click
// Each gesture leaves a trail that fades (Trail, below): a dot and a ring where a click landed (a right click in its
// own colour), the finger's path for a drag or a scroll, so it's plain whether and where a touch went through.
// The app's bar above it shows the app and window in front, with the others in its menu (one opened from there comes
// maximized), and a ⋮ menu to maximize or restore it, close it or quit its app (windows.ts on the machine).
// ⌨ opens the phone's keyboard, with Esc, Tab, Ctrl, ⌘ and arrows above it. Ctrl and ⌘ hold for the next key (both for
// Ctrl+⌘+F); ⌘ is Super, which a Mac takes as Command (⌘ Space: Spotlight).
//
// The stream goes straight between this phone and the machine when a direct (WebRTC) path can be made, and through the
// hub when it can't (ui.js deviceRtc). The info button says which: plain when direct, amber when through the hub; it
// opens a sheet with the path, its round trip, the frames per second, and why there's no direct path and what to try.
//
// noVNC (vendor/novnc: Ubuntu's novnc 1.3.0, core/ and vendor/ as installed, MPL-2.0) only connects and draws;
// input is ours, on a layer over its canvas. Its websocket is the machine's otto-device bridging to its VNC server
// (box/device/src/desktop.ts), through the hub.

import { devboxStatus, downCard } from './devbox.js';
import { app, deviceApps, deviceLock, deviceRtc, deviceSocket, deviceUnlock, deviceWindow, deviceWindows, esc, hubRoundTrip, rtcPath, send as nativeSend, whyNot } from './ui.js';

const NOVNC = './vendor/novnc';

export async function desktop({ device = '', box = '' } = {}) {
  // What this page sets going, undone when it's left for another (ide.js route): a desktop left running would keep
  // its connection and reconnect on its own, and the machine takes one viewer at a time.
  let gone = false;
  const stop = new AbortController(), on = { signal: stop.signal }, timers = [];
  const every = (fn, ms) => { timers.push(setInterval(fn, ms)); };
  const root = app;
  root.className = 'desktop';
  root.innerHTML = `
    <div id="view">
      <div id="target"></div>
      <div id="touch"></div>
      <div id="status">Connecting…</div>
      <div id="down"></div>
      <div id="lock" hidden>
        <svg class="padlock" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><rect x="5" y="10.5" width="14" height="10" rx="2.2"/><path d="M8.5 10.5V7.8a3.5 3.5 0 0 1 7 0v2.7"/></svg>
        <span id="locktext"></span>
        <button id="unlock"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M7.2 5.6A8 8 0 0 1 19.5 10"/><path d="M4.6 9.3A8 8 0 0 0 4.3 14"/><path d="M8.3 18.6c1-1.6 1.6-3.5 1.6-5.6a2.1 2.1 0 0 1 4.2 0c0 1.2-.1 2.4-.4 3.5"/><path d="M12 13c0 3-1 5.6-2.7 7.6"/><path d="M6.6 12.6a5.4 5.4 0 0 1 10.8.2c0 2.6-.5 5-1.5 7.2"/></svg>Unlock</button>
      </div>
      <div id="ptr"></div>
      <canvas id="trail"></canvas>
      <div id="pad"><div id="padthumb"></div></div>
    </div>
    <div id="infosheet" hidden></div>
    <div id="mini"><canvas id="minicv"></canvas><div id="win"><i class="tl"></i><i class="tr"></i><i class="bl"></i><i class="br"></i></div></div>
    <div id="keys">
      <button data-key="Escape">Esc</button><button data-key="Tab">Tab</button><button id="ctrl" data-mod="Control_L" aria-pressed="false">Ctrl</button><button id="cmd" data-mod="Super_L" aria-pressed="false" aria-label="Command">⌘</button>
      <button data-key="Left">←</button><button data-key="Up">↑</button><button data-key="Down">↓</button><button data-key="Right">→</button>
      <button data-key="Home">Home</button><button data-key="End">End</button>
    </div>
    <div id="bar">
      <button id="kb" aria-label="Keyboard"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><rect x="2.5" y="6" width="19" height="12" rx="2"/><path d="M6 10h.01M9.5 10h.01M13 10h.01M16.5 10h.01M7.5 14h9"/></svg></button>
      <button id="info" aria-label="Connection"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5.5M12 7.6v.01"/></svg></button>
      <div id="spacer" style="flex:1"></div>
      <button id="zoom" aria-label="Zoom out: show the whole desktop" aria-pressed="false"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.3 15.3 20.5 20.5M7.5 10.5h6"/><path class="plus" d="M10.5 7.5v6"/></svg></button>
      <button id="hover" aria-label="Hover: a tap only moves the pointer; long-press clicks" aria-pressed="false"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M5.5 3.5v15l4-3.8 2.7 5.8 2.6-1.2-2.7-5.7h5.4Z"/></svg></button>
      <button id="mode" aria-label="Switch between mobile and desktop"><svg class="phone" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="6.5" y="2.5" width="11" height="19" rx="2.2"/><path d="M11 18.5h2"/></svg><svg class="monitor" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="4" width="19" height="12.5" rx="1.8"/><path d="M9 20.5h6M12 16.5v4"/></svg><span id="modelabel">Mobile</span></button>
    </div>
    <textarea id="ime" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false"></textarea>`;
  const [{ default: RFB }, { default: KeyTable }, { default: keysyms }] = await Promise.all(
    [`${NOVNC}/core/rfb.js`, `${NOVNC}/core/input/keysym.js`, `${NOVNC}/core/input/keysymdef.js`].map(u => import(u)));

  const $ = id => document.getElementById(id);
  const view = $('view'), touch = $('touch'), ime = $('ime');
  const BTN = { left: 1, right: 4, wheelUp: 8, wheelDown: 16, wheelLeft: 32, wheelRight: 64 };
  const LONG_PRESS = 450, SLOP = 8, STEP = 28; // ms; px before a touch is a drag; px of finger per wheel notch
  // A scroll that starts within SNAP degrees of straight up/down (or across) stays on that axis, as a page scrolls;
  // its direction is read once the finger has gone LOCK px, steadier than at SLOP.
  const SNAP = 25, LOCK = 16;
  // A second tap this soon (ms) and this near (px on the phone) clicks exactly where the first did, so the desktop
  // takes them as a double-click (or a triple): a finger never lands on the same pixel twice, and macOS wants nearly that.
  const TWICE_MS = 450, TWICE_PX = 28;
  let prevTap = null;

  let rfb, canvas, fbW = 0, fbH = 0, scale = 1, ox = +(localStorage.getItem('desktop.ox') || 0), oy = 0;
  let x0 = 0, y0 = 0, fitH = 0, lastTapY = 0; // the view's height without the keyboard (the zoom); where the last tap was (desktop px)
  let whole = localStorage.getItem('desktop.whole') === '1'; // Desktop mode zoomed out: the whole desktop, no panning
  // Desktop mode zoomed in past fitting the height: the minimap's square resized smaller (1: fit the height).
  const MAX_ZOOM = 4;
  let zoom = Math.min(MAX_ZOOM, Math.max(1, +(localStorage.getItem('desktop.zoom') || 1)));
  let follow = true; // keep the last tap in view while typing; off once the scroll pad has moved the view, on again at the next tap
  root.classList.add('mini');
  const typing = () => root.classList.contains('typing');

  // Connection (reconnects by itself). An offline machine: the hub says so at once. For the devbox the panel's status
  // goes out with each attempt too: while it's stopped, the stopped card instead of a spinner.
  // The path the stream takes now: direct (WebRTC: its connection, for the round trip) or through the hub (why not
  // direct). Frames drawn are counted for the info sheet.
  // Only while the page is on screen: left hidden (another section, the second screen put away: the app says so,
  // AppWeb.shown) it asks the machine nothing, and after AWAY ms its stream is dropped too, until it's shown again.
  const AWAY = 15000;
  let path = null, attempt = 0, frames = 0, paused = document.hidden, away = 0;
  async function connect() {
    if (gone || paused) return;
    if (rfb && rfb._rfbConnectionState !== 'disconnected') { rfb.dropped = true; rfb.disconnect(); }
    $('target').replaceChildren(); // one canvas only: a leftover one would show unscaled over the live one
    $('status').textContent = 'Connecting…';
    $('status').hidden = false;
    const mine = ++attempt;
    const direct = await deviceRtc(device, 'desktop');
    if (mine !== attempt || gone) { direct.pc?.close(); return; } // another attempt started meanwhile, or the page left
    path = direct.channel ? { via: 'direct', pc: direct.pc } : { via: 'hub', why: direct.why };
    showPath();
    const r = rfb = new RFB($('target'), direct.channel ?? deviceSocket(device, 'desktop'), { shared: true });
    if (direct.pc) {
      r.addEventListener('disconnect', () => direct.pc.close());
      // The machine's end gone without a goodbye (its Otto restarted, the Mac asleep): the data channel stays "open"
      // while nothing comes, and the page showed the last picture for good. The connection's own state says so in
      // seconds: dropped, and so reconnected.
      direct.pc.addEventListener('connectionstatechange', () => {
        if (['disconnected', 'failed', 'closed'].includes(direct.pc.connectionState) && r === rfb && !r.dropped &&
          r._rfbConnectionState !== 'disconnected') r.disconnect();
      });
    }
    const flip = r._display.flip.bind(r._display); // one call per frame drawn
    r._display.flip = (...a) => { frames++; return flip(...a); };
    r.scaleViewport = false;
    r.clipViewport = false;
    r.resizeSession = false;
    r.focusOnClick = false;
    r.addEventListener('connect', () => { $('status').hidden = true; sizeTries = 0; setTimeout(requestSize, 300); checkLock(); });
    let opened = false;
    r.addEventListener('connect', () => { opened = true; });
    r.addEventListener('disconnect', async () => {
      if (r.dropped || r !== rfb || gone) return;
      $('status').hidden = false;
      $('status').textContent = 'Reconnecting…';
      const why = opened ? null : await whyNot(device);
      if (why && r === rfb) $('status').textContent = why;
      setTimeout(connect, why ? 5000 : 1500);
    });
    if (box) devboxStatus().then(async st => {
      if (st.state === 'running' || r !== rfb || r._rfbConnectionState === 'connected') return;
      r.dropped = true;
      r.disconnect();
      $('status').hidden = true;
      await downCard($('down'), st); // until it's running again
      $('down').innerHTML = '';
      connect();
    }, () => {});
  }
  // A Mac's lock screen: unlocked with the owner's fingerprint (the app asks for it; the Mac types its own password:
  // box/device/src/unlock.ts). Looked at on each connection, on coming back to the page and every 5 s while it's shown.
  // The fingerprint is asked for only by the Unlock button, never on its own. A check with no answer changes nothing.
  let unlocking = false, failed = false;
  async function checkLock() {
    if (document.hidden || unlocking || gone) return;
    const l = await deviceLock(device);
    if (unlocking || !l || gone) return;
    if (!l.locked) { $('lock').hidden = true; failed = false; return; }
    if (!failed) $('locktext').textContent = `${device} is locked`;
    $('lock').hidden = false;
  }
  async function unlock() {
    unlocking = true;
    $('unlock').disabled = true;
    $('locktext').textContent = 'Unlocking…';
    const r = await deviceUnlock(device);
    unlocking = false;
    if (gone) return;
    $('unlock').disabled = false;
    if (r.status === 200) { $('lock').hidden = true; failed = false; return; }
    failed = r.status !== 499;
    $('locktext').textContent = !failed ? `${device} is locked` : String(r.text).trim() || `Couldn't unlock (${r.status || 'no answer'})`;
  }
  $('unlock').addEventListener('click', unlock);
  every(checkLock, 5000);
  document.addEventListener('visibilitychange', () => {
    clearTimeout(away);
    if (document.hidden) {
      // The fingerprint prompt hides the page too while it's up: the stream stays for it.
      away = setTimeout(() => {
        if (gone || !document.hidden || unlocking) return;
        paused = true;
        attempt++; // a connection being made is given up
        if (rfb && rfb._rfbConnectionState !== 'disconnected') { rfb.dropped = true; rfb.disconnect(); }
      }, AWAY);
    } else if (paused) { paused = false; connect(); }
    else checkLock();
  }, on);

  connect();

  // The info button (plain: direct; amber: through the hub) and its sheet, refreshed each second while it's open.
  const info = $('info'), sheet = $('infosheet');
  let sheetTimer = 0, lastFrames = 0, lastAt = 0;
  function showPath() {
    info.classList.toggle('relayed', path?.via === 'hub');
    info.setAttribute('aria-label', path?.via === 'direct' ? 'Connection: direct' : 'Connection: through the hub, slower');
    if (!sheet.hidden) fillSheet();
  }
  async function fillSheet() {
    const now = performance.now();
    const fps = lastAt ? Math.round((frames - lastFrames) * 1000 / (now - lastAt)) : null;
    lastFrames = frames; lastAt = now;
    const direct = path?.via === 'direct';
    const p = direct ? await rtcPath(path.pc).catch(() => null) : null;
    const rtt = direct ? p?.rtt ?? null : await hubRoundTrip(device);
    if (sheet.hidden) return;
    const kind = !path ? 'Connecting…' : direct ? (p?.lan ? 'Direct, on this network' : 'Direct, over the internet') : 'Through the hub';
    sheet.innerHTML = `
      <div class="row"><span>Path</span><b class="${path && !direct ? 'warn' : ''}">${kind}</b></div>
      <div class="row"><span>Round trip</span><b>${rtt == null ? '…' : `${rtt} ms`}</b></div>
      <div class="row"><span>Frames</span><b>${fps == null ? '…' : `${fps} per second`}</b></div>
      ${!path || direct ? '' : `<p class="why">${esc(path.why || 'No direct path')}: the desktop comes through the hub, which adds delay.</p>
      <p class="tips">For a direct path: on mobile data, try Wi‑Fi; guest, office and public Wi‑Fi often keep devices from
      reaching each other, so try another network; a VPN on this phone can get in the way too.</p>
      <button id="retry">Try a direct path again</button>`}`;
    sheet.querySelector('#retry')?.addEventListener('click', () => { closeSheet(); connect(); });
  }
  const closeSheet = () => { sheet.hidden = true; clearInterval(sheetTimer); };
  info.addEventListener('click', () => {
    if (!sheet.hidden) return closeSheet();
    sheet.hidden = false;
    lastAt = 0;
    fillSheet();
    sheetTimer = setInterval(fillSheet, 1000);
  });
  touch.addEventListener('pointerdown', closeSheet, true); // a touch on the desktop puts it away

  // Fit the height, crop the width; ox = how far the view is panned, in screen pixels.
  function layout() {
    const c = $('target').querySelector('canvas'), vw = view.clientWidth, vh = view.clientHeight;
    // Not yet (no desktop, or hidden behind another tab): taken as laid out only once it is, so the check below
    // comes back until then.
    if (!c || !c.width || !vw || !vh) return;
    canvas = c; fbW = canvas.width; fbH = canvas.height;
    if (!typing() || !fitH) fitH = vh; // the keyboard doesn't change the zoom
    // Wider than the screen (Desktop): fit the height and pan. About the screen's shape or narrower: show it all.
    // Zoomed out (Desktop mode): show it all whatever its shape.
    const out = whole && root.classList.contains('desk');
    scale = out || fbW * fitH / fbH <= vw * 1.15 ? Math.min(fitH / fbH, vw / fbW) : fitH / fbH;
    if (root.classList.contains('desk') && !out) scale *= zoom; // zoomed in on the minimap
    const maxOx = Math.max(0, fbW * scale - vw), maxOy = Math.max(0, fbH * scale - vh);
    if (typing() && maxOy && follow) { // keep the spot last tapped (the field being typed into) above the keyboard
      const y = lastTapY * scale;
      if (y - oy > vh - 48 || y < oy) oy = y - vh * 0.6;
    }
    ox = Math.min(Math.max(0, ox), maxOx);
    oy = Math.min(Math.max(0, oy), maxOy);
    const fits = fbW * scale <= vw + 1;
    root.classList.toggle('fits', fits);
    x0 = fits ? (vw - fbW * scale) / 2 : -ox; // where the desktop's left edge is on screen
    y0 = out && !maxOy ? (vh - fbH * scale) / 2 : -oy; // and its top: zoomed out, centred
    canvas.style.transform = `translate(${x0}px, ${y0}px) scale(${scale})`;
    padLayout(vw, vh, maxOx, maxOy);
    miniWindow();
  }
  let shown = false, resizeSoon = 0;
  // The keyboard hidden by Android (its own button, Back) only shows as the page growing back to full height (the
  // hidden field keeps its focus): leave typing then. The page's height, not the view's: the minimap and the keys
  // row come and go with typing too.
  let kbUp = false, fullH = innerHeight;
  const watchKeyboard = () => {
    const h = innerHeight;
    if (!typing()) { fullH = h; kbUp = false; return; }
    if (h > fullH) fullH = h;
    if (h < fullH - 150) kbUp = true;
    else if (kbUp && h > fullH - 60) { ime.blur(); stopTyping(); }
  };
  addEventListener('resize', watchKeyboard, on);
  visualViewport?.addEventListener('resize', watchKeyboard, on);
  const resized = new ResizeObserver(() => {
    layout();
    const now = view.clientWidth > 0 && view.clientHeight > 0;
    if (now && !shown) setTimeout(requestSize, 300); // back from another tab: the desktop may have been resized meanwhile
    // The view resized (not by the keyboard): ask for a desktop that fits it, once it has settled.
    else if (now && !typing()) { clearTimeout(resizeSoon); resizeSoon = setTimeout(requestSize, 400); }
    shown = now;
  });
  resized.observe(view);
  every(() => { const c = $('target').querySelector('canvas'); if (c && (c !== canvas || c.width !== fbW || c.height !== fbH || !c.style.transform)) layout(); }, 300);
  // Back from another app: lay out again and ask for the size that fits now (the page may have been frozen).
  document.addEventListener('visibilitychange', () => { if (!document.hidden) setTimeout(() => { layout(); requestSize(); }, 300); }, on);

  // The scroll pad (keyboard up): drag the thumb, or touch anywhere on the pad to bring the thumb there.
  const pad = $('pad'), padThumb = $('padthumb'), PAD_H = 104;
  function padLayout(vw, vh, maxOx, maxOy) {
    const on = typing() && (maxOx > 0 || maxOy > 0);
    pad.classList.toggle('scrolls', on);
    if (!on) return;
    const fullW = fbW * scale, fullH = fbH * scale;
    const pw = Math.round(Math.min(160, Math.max(44, PAD_H * fullW / fullH)));
    pad.style.width = pw + 'px'; pad.style.height = PAD_H + 'px';
    const tw = Math.max(18, pw * Math.min(1, vw / fullW)), th = Math.max(18, PAD_H * Math.min(1, vh / fullH));
    padThumb.style.width = tw + 'px'; padThumb.style.height = th + 'px';
    padThumb.style.left = (maxOx ? (pw - tw) * ox / maxOx : (pw - tw) / 2) + 'px';
    padThumb.style.top = (maxOy ? (PAD_H - th) * oy / maxOy : 0) + 'px';
  }
  pad.addEventListener('pointerdown', e => {
    e.preventDefault(); // keep the keyboard up
    pad.setPointerCapture(e.pointerId);
    const t = padThumb.getBoundingClientRect();
    // On the thumb: carry it from where it was grabbed. Elsewhere: centre it on the finger.
    const on = e.clientX >= t.left && e.clientX <= t.right && e.clientY >= t.top && e.clientY <= t.bottom;
    const gx = on ? e.clientX - (t.left + t.width / 2) : 0, gy = on ? e.clientY - (t.top + t.height / 2) : 0;
    follow = false; // the pad decides now, not the last tap
    const move = ev => {
      const r = pad.getBoundingClientRect(), tw = padThumb.offsetWidth, th = padThumb.offsetHeight;
      const fx = Math.min(1, Math.max(0, (ev.clientX - gx - r.left - tw / 2) / Math.max(1, r.width - tw)));
      const fy = Math.min(1, Math.max(0, (ev.clientY - gy - r.top - th / 2) / Math.max(1, r.height - th)));
      ox = fx * Math.max(0, fbW * scale - view.clientWidth);
      oy = fy * Math.max(0, fbH * scale - view.clientHeight);
      layout();
    };
    move(e);
    pad.onpointermove = move;
    pad.onpointerup = pad.onpointercancel = () => { pad.onpointermove = null; localStorage.setItem('desktop.ox', String(Math.round(ox))); };
  });

  // Minimap: the whole desktop, redrawn a few times a second, with the slice in view marked.
  const minicv = $('minicv'), win = $('win');
  function miniWindow() {
    if (!fbW || !minicv.clientWidth) return;
    const k = minicv.clientWidth / fbW;
    win.style.left = `${minicv.offsetLeft + ox / scale * k}px`;
    win.style.top = `${minicv.offsetTop + oy / scale * k}px`;
    win.style.width = `${Math.min(fbW, view.clientWidth / scale) * k}px`;
    win.style.height = `${Math.min(fbH, view.clientHeight / scale) * k}px`;
  }
  every(() => {
    if (!canvas || !fbW || !root.classList.contains('mini') || typing() || document.hidden) return;
    const w = minicv.clientWidth * devicePixelRatio, h = Math.round(w * fbH / fbW);
    if (minicv.width !== w || minicv.height !== h) { minicv.width = w; minicv.height = h; minicv.style.aspectRatio = `${fbW} / ${fbH}`; }
    minicv.getContext('2d').drawImage(canvas, 0, 0, w, h);
    miniWindow();
  }, 400);
  // The minimap's square as a crop box. Grabbed by a corner dot: resized, the opposite corner staying put, its shape
  // always the view's; smaller zooms in, up to MAX_ZOOM, larger back out to fitting the height. Grabbed anywhere else on
  // it, its edges included (and a finger's width around it): moved, from where it was grabbed. Anywhere else on the
  // minimap: brought there, then moved. (Edges used to resize too, and taps meant to move it kept landing on them.)
  const mini = $('mini');
  const onMini = (x, y) => { const r = minicv.getBoundingClientRect(), k = r.width / fbW; return [(x - r.left) / k, (y - r.top) / k]; }; // desktop px
  const square = () => ({ l: ox / scale, t: oy / scale, w: Math.min(fbW, view.clientWidth / scale), h: Math.min(fbH, view.clientHeight / scale) }); // desktop px
  const place = (l, t) => { ox = l * scale; oy = t * scale; layout(); };
  let grab = null, lastTap = null;
  mini.addEventListener('pointerdown', e => {
    if (grab || !fbW) return; // one finger
    mini.setPointerCapture(e.pointerId);
    const w = win.getBoundingClientRect(), x = e.clientX, y = e.clientY;
    // On it: within a finger's width of it. A corner: within reach of its dot, less when the square is small, so
    // there's still somewhere to grab it to move it.
    const on = x > w.left - 22 && x < w.right + 22 && y > w.top - 22 && y < w.bottom + 22;
    const reach = Math.min(26, Math.max(12, Math.min(w.width, w.height) * 0.3));
    const sx = x - w.left < w.right - x ? -1 : 1, sy = y - w.top < w.bottom - y ? -1 : 1;
    const corner = Math.hypot(x - (sx < 0 ? w.left : w.right), y - (sy < 0 ? w.top : w.bottom)) < reach;
    const b0 = square();
    if (corner) {
      // The side (or corner) that stays: in desktop px.
      grab = { id: e.pointerId, at: [x, y, e.timeStamp], resize: true, sx, sy, ax: sx < 0 ? b0.l + b0.w : b0.l, ay: sy < 0 ? b0.t + b0.h : b0.t, cx: b0.l + b0.w / 2, cy: b0.t + b0.h / 2, base: scale / zoom };
    } else {
      if (!on) { const [cx, cy] = onMini(x, y); place(cx - b0.w / 2, cy - b0.h / 2); } // bring it under the finger
      const b1 = square(), [fx, fy] = onMini(x, y);
      grab = { id: e.pointerId, at: [x, y, e.timeStamp], resize: false, dx: fx - b1.l, dy: fy - b1.t };
    }
  });
  mini.addEventListener('pointermove', e => {
    if (!grab || e.pointerId !== grab.id) return;
    const [fx, fy] = onMini(e.clientX, e.clientY);
    if (!grab.resize) return place(fx - grab.dx, fy - grab.dy);
    const g = grab, aspect = view.clientWidth / view.clientHeight;
    // The width the finger asks for (a corner: whichever side asks for more), as a zoom.
    const wantW = Math.max(g.sx ? Math.abs(fx - g.ax) : 0, g.sy ? Math.abs(fy - g.ay) * aspect : 0, 1);
    zoom = Math.min(MAX_ZOOM, Math.max(1, view.clientWidth / (g.base * wantW)));
    layout(); // the new scale
    const b = square();
    const l = g.sx < 0 ? g.ax - b.w : g.sx > 0 ? g.ax : g.cx - b.w / 2;
    const t = g.sy < 0 ? g.ay - b.h : g.sy > 0 ? g.ay : g.cy - b.h / 2;
    place(l, t);
  });
  const lift = e => {
    if (!grab || e.pointerId !== grab.id) return;
    const [x, y, t] = grab.at;
    grab = null;
    // A tap (barely moved, quick); a second one soon after, near the first: back to the full height.
    const tap = Math.hypot(e.clientX - x, e.clientY - y) < 10 && e.timeStamp - t < 300;
    if (tap && lastTap && e.timeStamp - lastTap.t < 350 && Math.hypot(x - lastTap.x, y - lastTap.y) < 40) {
      const b = square(), cx = b.l + b.w / 2;
      zoom = 1;
      layout();
      place(cx - square().w / 2, 0);
      lastTap = null;
    } else lastTap = tap ? { x, y, t: e.timeStamp } : null;
    localStorage.setItem('desktop.zoom', String(zoom));
    localStorage.setItem('desktop.ox', String(Math.round(ox)));
  };
  mini.addEventListener('pointerup', lift);
  mini.addEventListener('pointercancel', lift);

  // Mode. Mobile: portrait, twice the free area here (the view with the keyboard down), so it fits whole.
  // Desktop: 1600×900, panned with the minimap.
  let mode = localStorage.getItem('desktop.mode') || 'mobile', sizeTries = 0;
  function wanted() {
    if (mode === 'desk') return { w: 1600, h: 900 };
    if (!view.clientWidth || !view.clientHeight) return null; // hidden (another tab is showing): ask again when it's back
    // The whole free area: the view plus the minimap, which hides when the desktop fits.
    const mini = $('mini'), h = (fitH || view.clientHeight) + (mini.offsetParent ? mini.offsetHeight : 0);
    return { w: Math.round(view.clientWidth) * 2, h: Math.round(h) * 2 };
  }
  function requestSize() {
    if (rfb?._rfbConnectionState !== 'connected') return;
    // The server says it can resize in its first frame, which may come just after 'connect'.
    if (!rfb._supportsSetDesktopSize) { if (sizeTries++ < 20) setTimeout(requestSize, 250); return; }
    sizeTries = 0;
    const want = wanted();
    if (!want || (fbW === want.w && fbH === want.h)) return;
    RFB.messages.setDesktopSize(rfb._sock, want.w, want.h, rfb._screenID, rfb._screenFlags);
  }
  function showMode() {
    root.classList.toggle('desk', mode === 'desk');
    root.classList.toggle('whole', whole);
    $('zoom').setAttribute('aria-pressed', whole);
    $('zoom').setAttribute('aria-label', whole ? 'Zoom in: fit the height and pan' : 'Zoom out: show the whole desktop');
    $('modelabel').textContent = mode === 'desk' ? 'Desktop' : 'Mobile';
  }
  showMode();
  $('mode').addEventListener('click', () => {
    mode = mode === 'desk' ? 'mobile' : 'desk';
    localStorage.setItem('desktop.mode', mode);
    showMode();
    ox = oy = 0;
    layout(); // the view's new height first (the minimap comes and goes with the mode), then ask for that size
    requestSize();
  });

  $('zoom').addEventListener('click', () => {
    whole = !whole;
    localStorage.setItem('desktop.whole', whole ? '1' : '');
    showMode();
    layout();
  });

  // Pointer messages to the desktop.
  const fb = (cx, cy) => {
    const r = view.getBoundingClientRect();
    return [Math.round((cx - r.left - x0) / scale), Math.round((cy - r.top - y0) / scale)];
  };
  const send = (x, y, mask) => { if (rfb?._rfbConnectionState === 'connected') RFB.messages.pointerEvent(rfb._sock, x, y, mask); };
  // A right click held a moment: macOS ignores one released at once.
  const click = (x, y, button) => {
    send(x, y, 0); send(x, y, button);
    if (button === BTN.right) setTimeout(() => send(x, y, 0), 150); else send(x, y, 0);
  };
  const notch = (x, y, button, n) => { for (let i = 0; i < n; i++) { send(x, y, button); send(x, y, 0); } };

  // Hover mode, for menus that open on hover: a tap only moves the pointer there (a ring marks it), so nothing is
  // clicked; a long-press clicks there and ends hover mode.
  let hovering = false;
  const setHover = on => { hovering = on; root.classList.toggle('hovering', on); $('hover').setAttribute('aria-pressed', on); };
  $('hover').addEventListener('click', () => setHover(!hovering));
  const ring = (cx, cy) => {
    const r = view.getBoundingClientRect(), p = $('ptr');
    p.style.left = (cx - r.left) + 'px'; p.style.top = (cy - r.top) + 'px';
    p.classList.add('on');
    requestAnimationFrame(() => requestAnimationFrame(() => p.classList.remove('on')));
  };

  const trail = new Trail($('trail'), view);

  // Windows: the desktop's apps and windows for the app's Desktop bar (Screen.kt showDesktop): the one in front as
  // the bar's title, the rest in its menu, and maximize and close beside it. Asked every few seconds, and at once
  // after an action or when the app asks (window.ccmDesktop(): the menu opened); acting: ccmDesktop(op, id), op one of
  // focus, open (maximized), maximize, close, quit, launch (an installed app: box/device/src/windows.ts). The installed
  // apps, for the menu's search: window.ccmDesktopApps(), answered as desktopApps.
  let winBusy = false;
  const windows = async () => {
    if (gone || winBusy || !device || document.hidden) return;
    winBusy = true;
    try { nativeSend('desktopBar', { state: await deviceWindows(device) }); } finally { winBusy = false; }
  };
  window.ccmDesktop = async (op, id) => {
    if (op) {
      const r = await deviceWindow(device, op, id);
      if (r.status !== 200) nativeSend('desktopBar', { state: { error: (r.text || `the hub said ${r.status}`).trim() } });
      setTimeout(windows, op === 'close' || op === 'quit' ? 800 : 250); // a closing app may ask to save first
    }
    await windows();
  };
  window.ccmDesktopApps = async () => {
    if (!gone && device) nativeSend('desktopApps', { state: await deviceApps(device) });
  };
  windows();
  every(windows, 4000);

  // Gestures.
  let g = null, fling = 0;
  touch.addEventListener('pointerdown', e => {
    if (g) return; // one finger at a time
    cancelAnimationFrame(fling);
    touch.setPointerCapture(e.pointerId);
    g = { id: e.pointerId, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, mode: 'pending', ax: 0, ay: 0, samples: [] };
    g.mark = trail.start(e.clientX, e.clientY);
    g.timer = setTimeout(() => { if (g?.mode === 'pending') { g.mode = 'armed'; navigator.vibrate?.(12); } }, LONG_PRESS);
  });
  touch.addEventListener('pointermove', e => {
    if (!g || e.pointerId !== g.id) return;
    const dx = e.clientX - g.x, dy = e.clientY - g.y, far = Math.hypot(e.clientX - g.x0, e.clientY - g.y0) > SLOP;
    if (far || g.mode !== 'pending') trail.move(g.mark, e.clientX, e.clientY, g.mode === 'armed' ? 'drag' : g.mode);
    if (g.mode === 'pending' && far) { clearTimeout(g.timer); g.mode = 'scroll'; }
    if (g.mode === 'armed' && far) { // long-press then drag: hold the left button
      g.mode = 'drag';
      const [x, y] = fb(g.x0, g.y0);
      send(x, y, 0); send(x, y, BTN.left);
    }
    if (g.mode === 'drag') send(...fb(e.clientX, e.clientY), BTN.left);
    if (g.mode === 'scroll') {
      if (g.lock === undefined) {
        const tx = e.clientX - g.x0, ty = e.clientY - g.y0;
        if (Math.hypot(tx, ty) < LOCK) return; // g.x/g.y stay put: this bit counts once the axis is known
        const deg = Math.atan2(Math.abs(ty), Math.abs(tx)) * 180 / Math.PI;
        g.lock = deg > 90 - SNAP ? 'y' : deg < SNAP ? 'x' : null;
      }
      scrollBy(g, g.lock === 'y' ? 0 : dx, g.lock === 'x' ? 0 : dy, e.clientX, e.clientY);
      g.samples.push({ t: e.timeStamp, x: e.clientX, y: e.clientY });
      if (g.samples.length > 6) g.samples.shift();
    }
    g.x = e.clientX; g.y = e.clientY;
  });
  const end = e => {
    if (!g || e.pointerId !== g.id) return;
    clearTimeout(g.timer);
    const [x, y] = fb(g.x, g.y);
    if (g.mode === 'pending' && hovering) { send(...fb(g.x0, g.y0), 0); ring(g.x0, g.y0); }
    else if (g.mode === 'pending') {
      const near = prevTap && e.timeStamp - prevTap.t < TWICE_MS && Math.hypot(g.x0 - prevTap.cx, g.y0 - prevTap.cy) < TWICE_PX;
      const p = near ? prevTap.p : fb(g.x0, g.y0);
      prevTap = { t: e.timeStamp, cx: near ? prevTap.cx : g.x0, cy: near ? prevTap.cy : g.y0, p }; // and a third: a triple-click
      lastTapY = p[1]; follow = true; click(...p, BTN.left);
    }
    else if (g.mode === 'armed' && hovering) { const p = fb(g.x0, g.y0); lastTapY = p[1]; follow = true; click(...p, BTN.left); setHover(false); }
    else if (g.mode === 'armed') click(...fb(g.x0, g.y0), BTN.right);
    else if (g.mode === 'drag') send(x, y, 0);
    else if (g.mode === 'scroll' && e.type === 'pointerup') momentum(g, e.timeStamp);
    if (g.mode === 'scroll') localStorage.setItem('desktop.ox', String(Math.round(ox)));
    // What the gesture did, for its trail: a click (left, right, or the pointer moved in hover mode), a drag, a scroll.
    const kind = g.mode === 'pending' ? (hovering ? 'hover' : 'click') : g.mode === 'armed' ? (hovering ? 'click' : 'right') : g.mode;
    trail.end(g.mark, e.type === 'pointercancel' && g.mode === 'pending' ? null : kind);
    g = null;
  };
  touch.addEventListener('pointerup', end);
  touch.addEventListener('pointercancel', end);

  // Finger down = content down: first the view moves (as on a map) while there's more of the desktop that way, then
  // what's left is the wheel (up); finger right = view left, then wheel left. One notch per STEP px of finger.
  function scrollBy(st, dx, dy, cx, cy) {
    const maxOx = Math.max(0, fbW * scale - view.clientWidth), maxOy = Math.max(0, fbH * scale - view.clientHeight);
    if (!root.classList.contains('fits') && (maxOx || maxOy)) {
      const nx = Math.min(maxOx, Math.max(0, ox - dx)), ny = Math.min(maxOy, Math.max(0, oy - dy));
      if (nx !== ox || ny !== oy) {
        dx -= ox - nx; dy -= oy - ny; // what the view took
        ox = nx; oy = ny; follow = false;
        layout();
      }
    }
    st.ax += dx; st.ay += dy;
    const [x, y] = fb(cx, cy);
    const ny = Math.trunc(st.ay / STEP), nx = Math.trunc(st.ax / STEP);
    if (ny) { notch(x, y, ny > 0 ? BTN.wheelUp : BTN.wheelDown, Math.abs(ny)); st.ay -= ny * STEP; }
    if (nx) { notch(x, y, nx > 0 ? BTN.wheelLeft : BTN.wheelRight, Math.abs(nx)); st.ax -= nx * STEP; }
  }
  function momentum(s, upAt) {
    const a = s.samples[0], b = s.samples.at(-1);
    if (!a || b.t - a.t < 10 || s.samples.length < 3) return;
    if (upAt - b.t > 80) return; // the finger had stopped before it lifted: no fling
    let vx = (b.x - a.x) / (b.t - a.t) * 16, vy = (b.y - a.y) / (b.t - a.t) * 16; // px per frame
    if (s.lock === 'y') vx = 0; else if (s.lock === 'x') vy = 0;
    if (Math.hypot(vx, vy) < 6) return;
    const st = { ax: 0, ay: 0 }, at = [b.x, b.y];
    const step = () => {
      vx *= 0.94; vy *= 0.94;
      if (Math.hypot(vx, vy) < 1) return;
      scrollBy(st, vx, vy, ...at);
      fling = requestAnimationFrame(step);
    };
    fling = requestAnimationFrame(step);
  }

  // Keyboard: a hidden field takes the phone keyboard's text; special keys come from the row above it.
  const key = (sym, down) => rfb?.sendKey(sym, null, down);
  const SENTINEL = '  ';
  const mods = [...document.querySelectorAll('#keys button[data-mod]')];
  const held = () => mods.filter(b => b.getAttribute('aria-pressed') === 'true').map(b => KeyTable['XK_' + b.dataset.mod]);
  const tap = sym => {
    const on = held();
    for (const m of on) key(m, true);
    key(sym);
    for (const m of on.reverse()) key(m, false);
    for (const b of mods) b.setAttribute('aria-pressed', 'false');
  };
  const reset = () => { ime.value = SENTINEL; ime.setSelectionRange(SENTINEL.length, SENTINEL.length); };
  const typeText = text => { for (const ch of text) tap(ch === '\n' ? KeyTable.XK_Return : keysyms.lookup(ch.codePointAt(0))); };
  let composing = false;
  ime.addEventListener('compositionstart', () => { composing = true; });
  ime.addEventListener('compositionend', e => { composing = false; typeText(e.data || ''); reset(); });
  ime.addEventListener('input', e => {
    if (composing || e.isComposing) return;
    if (e.inputType === 'deleteContentBackward') tap(KeyTable.XK_BackSpace);
    else if (e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph') tap(KeyTable.XK_Return);
    else if (e.data) typeText(e.data);
    reset();
  });
  ime.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); tap(KeyTable.XK_Return); }
    else if (e.key === 'Backspace' && ime.value === SENTINEL) { e.preventDefault(); tap(KeyTable.XK_BackSpace); }
  });
  const stopTyping = () => { root.classList.remove('typing'); kbUp = false; oy = 0; layout(); };
  $('kb').addEventListener('click', () => {
    if (root.classList.toggle('typing')) { reset(); follow = true; ime.focus(); layout(); } else { ime.blur(); stopTyping(); }
  });
  ime.addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== ime && typing()) stopTyping(); }, 150));
  for (const b of document.querySelectorAll('#keys button[data-key]')) {
    b.addEventListener('pointerdown', e => e.preventDefault()); // keep the keyboard up
    b.addEventListener('click', () => tap(KeyTable['XK_' + b.dataset.key]));
  }
  for (const b of mods) {
    b.addEventListener('pointerdown', e => e.preventDefault());
    b.addEventListener('click', () => b.setAttribute('aria-pressed', b.getAttribute('aria-pressed') !== 'true'));
  }

  return () => {
    gone = true;
    delete window.ccmDesktop;
    delete window.ccmDesktopApps;
    stop.abort();
    timers.forEach(clearInterval);
    clearInterval(sheetTimer);
    clearTimeout(away);
    resized.disconnect();
    if (rfb) { rfb.dropped = true; try { rfb.disconnect(); } catch {} }
  };
}

/**
 * Where each touch went, drawn over the desktop and faded out: a dot and a widening ring where a click landed (accent;
 * a right click amber; the pointer only moved, in hover mode, a ring alone), and the finger's path for a drag (accent)
 * or a scroll (white). A path fades point by point, its oldest part first. Nothing is drawn while nothing is left.
 */
export class Trail {
  static FADE = 900; // ms a mark takes to fade out
  constructor(canvas, over) {
    this.cv = canvas; this.over = over; this.marks = []; this.frame = 0;
    this.ctx = canvas.getContext('2d');
  }
  start(x, y) {
    const m = { kind: 'pending', pts: [{ x, y, t: performance.now() }], end: 0 };
    this.marks.push(m);
    this.kick();
    return m;
  }
  move(m, x, y, mode) {
    if (!m) return;
    m.kind = mode === 'drag' ? 'drag' : mode === 'scroll' ? 'scroll' : m.kind;
    m.pts.push({ x, y, t: performance.now() });
    this.kick();
  }
  /** The gesture is over: kind says what it did (null: nothing, and its mark goes). */
  end(m, kind) {
    if (!m) return;
    if (!kind) { this.marks = this.marks.filter(x => x !== m); return; }
    m.kind = kind;
    m.end = performance.now();
    this.kick();
  }
  kick() { if (!this.frame) this.frame = requestAnimationFrame(() => this.draw()); }
  draw() {
    this.frame = 0;
    const now = performance.now(), F = Trail.FADE, r = this.over.getBoundingClientRect(), dpr = devicePixelRatio || 1;
    const w = Math.round(r.width * dpr), h = Math.round(r.height * dpr);
    if (this.cv.width !== w || this.cv.height !== h) { this.cv.width = w; this.cv.height = h; }
    const c = this.ctx;
    c.setTransform(dpr, 0, 0, dpr, -r.left * dpr, -r.top * dpr); // client coordinates
    c.clearRect(r.left, r.top, r.width, r.height);
    const css = getComputedStyle(this.cv);
    const accent = css.getPropertyValue('--accent').trim() || '#ab9cf2', amber = '#f2b84b';
    // Old marks go; a path's points fade by their own age once the finger has lifted, the newest part last.
    this.marks = this.marks.filter(m => !m.end || now - m.end < F || (m.kind === 'drag' || m.kind === 'scroll') && now - m.pts.at(-1).t < F);
    for (const m of this.marks) {
      if (m.kind === 'drag' || m.kind === 'scroll') {
        c.lineCap = 'round'; c.lineJoin = 'round';
        c.lineWidth = m.kind === 'drag' ? 6 : 4;
        c.strokeStyle = m.kind === 'drag' ? accent : '#ffffff';
        // One stroke per run of segments at the same (stepped) opacity: no beads where separate strokes overlap.
        const peak = m.kind === 'drag' ? 0.9 : 0.55;
        let run = null;
        const flush = () => { if (run) { c.globalAlpha = run.alpha; c.stroke(); run = null; } };
        for (let i = 1; i < m.pts.length; i++) {
          const a = m.pts[i - 1], b = m.pts[i];
          const age = m.end ? now - Math.max(b.t, m.end - F / 2) : 0; // still down: all of it shows
          const alpha = Math.round(Math.max(0, 1 - age / F) * peak * 20) / 20;
          if (run && run.alpha !== alpha) flush();
          if (alpha <= 0) continue;
          if (!run) { run = { alpha }; c.beginPath(); c.moveTo(a.x, a.y); }
          c.lineTo(b.x, b.y);
        }
        flush();
        continue;
      }
      // A click (or a touch not yet decided): at the first point, where the click goes.
      const p = m.pts[0], age = m.end ? (now - m.end) / F : 0, fade = Math.max(0, 1 - age);
      const color = m.kind === 'right' ? amber : accent;
      if (m.kind !== 'hover') {
        c.globalAlpha = (m.end ? fade : 0.5) * 0.85;
        c.fillStyle = color;
        c.beginPath(); c.arc(p.x, p.y, 6, 0, Math.PI * 2); c.fill();
      }
      if (m.end) {
        c.globalAlpha = fade * 0.9;
        c.strokeStyle = color; c.lineWidth = 2.5;
        c.beginPath(); c.arc(p.x, p.y, 10 + 22 * Math.min(1, age * 1.6), 0, Math.PI * 2); c.stroke();
      }
    }
    c.globalAlpha = 1;
    if (this.marks.length) this.kick();
  }
}
