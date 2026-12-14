// One chat on the Kindle: pages like a book (tap the left third for back, anywhere else for next; swiping scrolls
// too), new messages polled from the hub, a reply box that grows. ES5 only: the Kindle's browser is old.
// CHAT is this chat's API path (/api/chat/<machine>/<agent>/<id>), or '' on the list. The list and the chat are two
// panes of this one page: ☰ and a tap on a chat swap them in place, with no page load.
(function () {
  var LINE = 32;
  var KEEP = 3; // lines of the previous page kept at the top of the next one, so you don't lose your place
  var page = document.getElementById('page');
  var flow = document.getElementById('flow');
  var reply = document.getElementById('reply');
  var text = document.getElementById('text');
  var sendb = document.getElementById('sendb');
  var menub = document.getElementById('menub');
  // In the empty reply box: which chat this is (so a message doesn't go to the wrong one), and its model line.
  var hint = document.getElementById('hint');
  var h = 0, step = 0, end = 0;
  var cursor = '', state = '', title = '', sending = false, timer = null;
  // The chat in the chat pane (its API path). Opening another swaps it in place: gen tells a late answer for the one before to go.
  var chat = CHAT, gen = 0;
  var offline = false; // the last check failed, and the toast said so
  var inflight = false, again = false; // one check at a time: two at once would both add the same messages
  var statusEl = null, statusMsg = '';
  var queued = []; // sent messages shown greyed at the bottom until the chat itself brings them back
  var older = null, olderEl = null; // the cursor for earlier messages; the "Earlier messages" button above them
  var seen = {}; // the items on the page, by id: one is never added twice
  // Battery: the Kindle sleeps its Wi-Fi only between requests, and redraws e-ink on any DOM change. So the page is
  // touched only when something changed, checks slow down as the chat goes quiet, and stop after PAUSE_MS without a
  // tap until you touch the screen again.
  var PAUSE_MS = 10 * 60 * 1000;
  var changed = new Date().getTime(), touched = changed, paused = false;

  function layout(follow) {
    if (art) {
      // The artifacts pane covers the chat area; the chat underneath stays laid out but unpainted, so its updates
      // don't redraw the e-ink.
      artH = Math.floor((window.innerHeight - reply.offsetHeight - BAR) / LINE) * LINE;
      artpage.style.height = artH + 'px';
      artStep = Math.max(LINE, artH - KEEP * LINE);
      artEnd = Math.max(0, artflow.offsetHeight - artH);
    }
    page.style.visibility = art ? 'hidden' : '';
    var avail = window.innerHeight - reply.offsetHeight;
    var atEnd = page.scrollTop >= end - 2;
    h = Math.floor(avail / LINE) * LINE; // whole lines only
    page.style.height = h + 'px';
    step = Math.max(LINE, h - KEEP * LINE);
    end = Math.max(0, flow.offsetHeight - h);
    // Where you are is kept: the page must never move under you. It follows new messages only if you're at the bottom.
    if (follow === false && !atEnd) page.scrollTop = Math.min(page.scrollTop, end);
    else page.scrollTop = end;
  }

  // A tap moves one page from wherever you are (swiping can leave you between pages), keeping KEEP lines.
  function turn(dir) {
    page.scrollTop = Math.max(0, Math.min(end, page.scrollTop + dir * step));
  }
  page.onclick = function (e) {
    e = e || window.event;
    var t = e.target || e.srcElement;
    while (t && t !== page && t.tagName !== 'A') t = t.parentNode;
    if (t && t.tagName === 'A' && artLink(t)) return false;
    if ((e.target || e.srcElement).tagName === 'BUTTON' || (t && t.tagName === 'A')) return;
    turn(e.clientX < window.innerWidth * 0.3 ? -1 : 1);
  };

  // Artifacts: the doc button in the reply box shows the hub's newest over the chat, where you left it, and hides
  // it again. art: '' hidden, 'home' the list, else the one open ('<id>' or '<id>/v<n>').
  var split = document.getElementById('split'), artpage = document.getElementById('artpage');
  var artflow = document.getElementById('artflow'), arttitle = document.getElementById('arttitle'), artb = document.getElementById('artb');
  var BAR = 42, art = '', artLast = 'home', artShown = '', artH = 0, artStep = 0, artEnd = 0;
  // An artifact link (the hub's /a/<id>[/v<n>]) opens in the pane instead of leaving the chat.
  function artLink(a) {
    var m = /^https?:\/\/artifacts\.[^\/]+\/a\/([A-Za-z0-9_-]{6,64})(?:\/(v\d+))?\/?$/.exec(a.getAttribute('href') || '') ||
      /^\/art\/([A-Za-z0-9_-]{6,64})(?:\/(v\d+))?$/.exec(a.getAttribute('href') || '');
    if (!m) return false;
    showArt(m[1] + (m[2] ? '/' + m[2] : ''));
    return true;
  }
  function remember() {
    try { if (art) localStorage.setItem('art', art); else localStorage.removeItem('art'); } catch (e) {}
  }
  // Where you were in each artifact (and the list), so closing the pane and opening it again, or a reload, keeps it.
  function artPos(v, top) {
    try {
      if (top === undefined) return parseInt(localStorage.getItem('artpos:' + v), 10) || 0;
      localStorage.setItem('artpos:' + v, String(top));
    } catch (e) {}
    return 0;
  }
  function artTitle(t) {
    arttitle.innerHTML = '';
    arttitle.appendChild(document.createTextNode(t));
  }
  function showArt(v) {
    if (artShown) artPos(artShown, artpage.scrollTop);
    art = artLast = v;
    artShown = '';
    remember();
    artTitle(v === 'home' ? 'Artifacts' : '');
    split.className = v === 'home' ? 'split home' : 'split'; // the list has only × (Back would just hide)
    split.style.display = 'block';
    artpage.scrollTop = 0;
    var hit = artKept(v);
    if (hit) artRender(v, 200, hit, true); else artflow.innerHTML = '<p class="note">Loading&hellip;</p>';
    label();
    layout(false);
    // Asked again even when kept (a doc can get a new version): redrawn only if it changed, where you were
    request('GET', v === 'home' ? '/api/arts' : '/api/art/' + v, null, function (code, body) {
      if (art !== v) return; // moved on meanwhile
      if (hit && (code !== 200 || body === hit)) return; // what's shown is current, or can't be checked now
      if (code === 200) artKeep(v, body);
      artRender(v, code, body, !hit);
    });
  }
  // The last few artifacts opened (and the list), as the hub sent them: opening one again shows it at once
  var ARTS_KEPT = 10, ART_KEPT_MAX = 400000, artKeptList = []; // [{v, body}], newest first; a huge doc isn't kept
  function artKept(v) {
    for (var i = 0; i < artKeptList.length; i++) if (artKeptList[i].v === v) return artKeptList[i].body;
    return null;
  }
  function artKeep(v, body) {
    for (var i = 0; i < artKeptList.length; i++) if (artKeptList[i].v === v) { artKeptList.splice(i, 1); break; }
    if (body.length > ART_KEPT_MAX) return;
    artKeptList.unshift({v: v, body: body});
    if (artKeptList.length > ARTS_KEPT + 1) artKeptList.pop(); // + 1: the list
  }
  function artRender(v, code, body, first) {
    var top = artpage.scrollTop;
    if (code !== 200) {
      artflow.innerHTML = '<p class="note">Couldn\'t load: ' + why(code, body).replace(/</g, '&lt;') + '</p>';
    } else if (v === 'home') {
      artflow.innerHTML = '';
      var list = JSON.parse(body).arts;
      for (var i = 0; i < list.length; i++) artflow.appendChild(artRow(list[i]));
      if (!list.length) artflow.innerHTML = '<p class="note">No artifacts yet.</p>';
    } else {
      var d = JSON.parse(body);
      artTitle(d.title);
      artflow.innerHTML = '<div class="msg doc">' + d.html + '</div>';
      // An image without a size in the page moves what's below it once it loads: the pages are counted again then
      var ims = artflow.getElementsByTagName('img');
      for (var k = 0; k < ims.length; k++) if (!ims[k].getAttribute('height')) ims[k].onload = function () { layout(false); };
    }
    layout(false);
    if (code === 200) {
      artpage.scrollTop = Math.min(first ? artPos(v) : top, artEnd);
      artShown = v;
    }
  }
  function artRow(a) {
    var r = document.createElement('a');
    r.className = 'row';
    r.href = '/art/' + a.id;
    var tag = document.createElement('span');
    tag.className = 'tag';
    tag.appendChild(document.createTextNode(a.label));
    r.appendChild(tag);
    r.appendChild(document.createTextNode(a.title));
    var ago = document.createElement('span');
    ago.className = 'ago';
    ago.appendChild(document.createTextNode(a.ago));
    r.appendChild(ago);
    return r;
  }
  function hideArt() {
    if (artShown) artPos(artShown, artpage.scrollTop);
    artShown = '';
    art = '';
    remember();
    split.style.display = 'none';
    artflow.innerHTML = '';
    label();
    layout(false);
  }
  document.getElementById('artx').onclick = hideArt;
  document.getElementById('arttop').onclick = function () { artpage.scrollTop = 0; };
  // A doc's own #links (its index): the heading carrying that anchor comes to the top of the pane
  function artJump(a) {
    try { a = decodeURIComponent(a); } catch (e) {}
    a = a.toLowerCase();
    var ps = artflow.getElementsByTagName('*'); // headings (p) and the doc's own <a id> targets (span)
    for (var i = 0; i < ps.length; i++) {
      if (ps[i].getAttribute('data-a') !== a) continue;
      var y = ps[i].getBoundingClientRect().top - artflow.getBoundingClientRect().top;
      artpage.scrollTop = Math.max(0, Math.min(artEnd, Math.round(y) - 8));
      return;
    }
    toast('No such section here.');
  }
  document.getElementById('artback').onclick = function () { showArt('home'); };
  artpage.onclick = function (e) {
    e = e || window.event;
    var t = e.target || e.srcElement;
    while (t && t !== artpage && t.tagName !== 'A') t = t.parentNode; // a list row's tag or date
    if (t && t.tagName === 'A' && artLink(t)) return false;
    if (t && t.tagName === 'A' && (t.getAttribute('href') || '').charAt(0) === '#') { artJump(t.getAttribute('href').slice(1)); return false; }
    if (t && t.tagName === 'A') return;
    var dir = e.clientX < window.innerWidth * 0.3 ? -1 : 1;
    artpage.scrollTop = Math.max(0, Math.min(artEnd, artpage.scrollTop + dir * artStep));
  };
  artb.onclick = function () { if (art) hideArt(); else showArt(artLast); };

  function grow() {
    text.style.height = 'auto';
    var max = 6 * 30 + 16;
    text.style.height = Math.min(text.scrollHeight, max) + 'px';
    text.style.overflowY = text.scrollHeight > max ? 'auto' : 'hidden';
    sendb.style.height = text.offsetHeight + 'px';
    var mb = document.getElementById('micb');
    if (mb) mb.style.height = sendb.style.height; // the mic as tall as Send: its black fill and label grow with the box
    label();
    layout(false);
  }
  text.oninput = grow;
  text.onkeyup = grow;

  // While the agent works and the box is empty, Send is Stop: it interrupts the turn (the chat is kept). With
  // something typed it sends as usual, which the agent reads mid-turn.
  var stopping = false;
  function stopMode() { return state === 'working' && !text.value && !sending && !mic; }
  function label() {
    var t = sending || stopping || (mic && mic.send) ? '…' : stopMode() ? 'Stop' : 'Send';
    if (sendb.innerHTML !== t) sendb.innerHTML = t;
    // ☰ (back to the chats) and the chat's name only while the box is empty, so a draft gets the box's full width.
    var menu = !text.value;
    if ((menub.style.display !== 'none') !== menu) menub.style.display = artb.style.display = hint.style.display = menu ? '' : 'none';
    if (artb.className !== (art ? 'on' : '')) artb.className = art ? 'on' : ''; // black while artifacts are shown
    if (text.className !== (menu ? 'withmenu' : '')) text.className = menu ? 'withmenu' : '';
  }

  function setHint(id, t) {
    var el = document.getElementById(id);
    if (el.getAttribute('data-t') === t) return; // unchanged: don't redraw
    el.setAttribute('data-t', t);
    el.innerHTML = '';
    el.appendChild(document.createTextNode(t));
  }
  hint.onclick = function () { text.focus(); };

  function statusLine() {
    return state === 'working' ? 'Working…' : state === 'waiting' ? 'Waiting for you.' : '';
  }

  // The line under the last message; returns whether the page changed.
  function showStatus(msg) {
    if (msg === statusMsg && (!statusEl || statusEl === flow.lastChild)) return false;
    statusMsg = msg;
    if (!msg) {
      if (statusEl) { flow.removeChild(statusEl); statusEl = null; }
      return true;
    }
    if (!statusEl) { statusEl = document.createElement('p'); statusEl.className = 'status'; }
    statusEl.innerHTML = '';
    statusEl.appendChild(document.createTextNode(msg));
    if (statusEl !== flow.lastChild) flow.appendChild(statusEl); // always last
    return true;
  }

  // Errors show in a toast above the reply box: the Kindle browser doesn't show alert(). A tap on it, or 10 s,
  // closes it.
  var toastEl = null, toastTimer = null;
  function toast(msg) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.className = 'toast';
      toastEl.onclick = hideToast;
      document.body.appendChild(toastEl);
    }
    toastEl.innerHTML = '';
    toastEl.appendChild(document.createTextNode(msg));
    toastEl.style.bottom = reply.offsetHeight + 8 + 'px';
    toastEl.style.display = 'block';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, 10000);
  }
  function hideToast() {
    clearTimeout(toastTimer);
    if (toastEl) toastEl.style.display = 'none';
  }
  // Why a request failed, in words: status 0 is no answer at all (Wi-Fi off, the hub unreachable).
  function why(code, body) {
    if (!code) return 'no connection (is the Kindle\'s Wi-Fi on?)';
    body = (body || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
    return body && body.length < 300 ? body : 'error ' + code;
  }

  function request(method, url, body, done) {
    var x = new XMLHttpRequest();
    x.open(method, url, true);
    if (body) {
      x.setRequestHeader('Content-Type', 'application/json');
      x.setRequestHeader('X-Ink', '1');
    }
    x.onreadystatechange = function () {
      if (x.readyState === 4) done(x.status, x.responseText);
    };
    x.send(body ? JSON.stringify(body) : null);
  }

  // Every 3 s while the agent works; else 8 s for a minute after something changed, then 25 s.
  function delay() {
    var quiet = new Date().getTime() - changed;
    if (state === 'working' || sending) return 3000;
    return quiet < 60000 ? 8000 : 25000;
  }

  function later(ms) {
    clearTimeout(timer);
    timer = setTimeout(poll, ms);
  }

  function add(items, at) {
    var n = 0;
    for (var i = 0; i < items.length; i++) {
      if (seen[items[i].id]) continue;
      seen[items[i].id] = 1;
      var div = document.createElement('div');
      div.innerHTML = items[i].html;
      flow.insertBefore(div, at);
      // Your own message is in the chat now: its greyed copy goes
      if (at === (queued[0] || null) && items[i].mine && queued.length) { flow.removeChild(queued.shift()); at = queued[0] || null; }
      n++;
    }
    return n;
  }

  function poll() {
    clearTimeout(timer);
    timer = null;
    if (view !== 'chat') return;
    if (inflight) { again = true; return; }
    if (new Date().getTime() - touched > PAUSE_MS) {
      paused = true;
      if (showStatus('Paused to save battery. Tap to refresh.')) layout(false);
      return;
    }
    inflight = true;
    var g = gen;
    var url = chat + (cursor ? '?after=' + encodeURIComponent(cursor) + '&state=' + encodeURIComponent(state) + '&title=' + encodeURIComponent(title) : '');
    request('GET', url, null, function (code, body) {
      inflight = false;
      if (g !== gen) { again = false; poll(); return; } // switched chats meanwhile
      if (code === 200) {
        var d = JSON.parse(body);
        if (!d.same) {
          var was = state, dirty = false, fresh = !cursor || d.reset;
          if (fresh) { flow.innerHTML = ''; statusEl = null; statusMsg = ''; queued = []; seen = {}; olderEl = null; dirty = true; }
          if (d.title && d.title !== title) { title = d.title; document.title = title; }
          setHint('hintname', title || 'Chat');
          if (add(d.items, queued[0] || (statusEl && statusEl.parentNode === flow ? statusEl : null))) dirty = true;
          if (fresh) showOlder(d.older);
          if (d.cursor) cursor = d.cursor;
          state = d.state;
          setHint('hintctx', d.line || '');
          label();
          if (showStatus(statusLine())) dirty = true;
          if (dirty || was !== state) changed = new Date().getTime();
          if (dirty) layout(fresh ? undefined : false);
          if (d.more) again = true; // more was written than one answer carries
        }
      } else if (!cursor) {
        flow.innerHTML = '<p class="note">Couldn\'t load the chat: ' + why(code, body).replace(/</g, '&lt;') + '. Reload to try again.</p>';
      } else if (!offline) {
        offline = true; // said once per outage; checks go on as usual
        toast('Lost touch with the chat: ' + why(code, body) + '. Still trying.');
      }
      if (code === 200 && offline) {
        offline = false;
        hideToast();
      }
      if (again) { again = false; poll(); } else later(delay());
    });
  }

  // Any touch counts as reading: it resumes a paused page and brings the next check forward.
  function touch() {
    touched = new Date().getTime();
    if (paused) {
      paused = false;
      changed = touched;
      if (view === 'list') listPoll(); else poll();
    } else if (timer && delay() > 8000) {
      changed = touched;
      poll();
    }
  }
  document.addEventListener('click', touch, true);
  document.addEventListener('keydown', touch, true);
  page.addEventListener('scroll', function () { touched = new Date().getTime(); });

  sendb.onclick = function () {
    if (stopMode()) {
      if (stopping) return;
      stopping = true;
      label();
      request('POST', chat + '/stop', {}, function (code, body) {
        stopping = false;
        if (code === 200) {
          if (!JSON.parse(body).stopped) toast('Nothing was running.');
          changed = new Date().getTime();
          later(1500);
        } else toast('Not stopped: ' + why(code, body));
        label();
      });
      return;
    }
    // Send while dictating stops the mic, waits for its last words, then sends: one press instead of two
    if (mic) {
      if (mic.send) return;
      var m = mic;
      m.send = true;
      micStop(m);
      label();
      // a hub that never says done still sends what is there
      setTimeout(function () { if (mic === m) micEnd(''); }, 8000);
      return;
    }
    sendNow();
  };
  function sendNow() {
    var t = text.value.replace(/^\s+|\s+$/g, '');
    if (sending || !t) return label();
    sending = true;
    // Shown at once, greyed, below the chat; it goes when the chat itself brings the message back.
    var q = document.createElement('div');
    q.className = 'msg me queued';
    var para = document.createElement('p');
    para.appendChild(document.createTextNode(t));
    q.appendChild(para);
    flow.insertBefore(q, statusEl && statusEl.parentNode === flow ? statusEl : null);
    queued.push(q);
    text.value = '';
    draft('');
    grow();
    layout();
    var g = gen, to = chat;
    request('POST', to + '/send', {text: t}, function (code, body) {
      sending = false;
      if (g !== gen) { if (code !== 200) toast('Not sent to the chat you left: ' + why(code, body)); label(); return; }
      if (code === 200) {
        changed = new Date().getTime();
        later(1500);
      } else {
        for (var i = 0; i < queued.length; i++) if (queued[i] === q) queued.splice(i, 1);
        if (q.parentNode) flow.removeChild(q);
        text.value = t + (text.value ? ' ' + text.value : '');
        grow();
        toast('Not sent: ' + why(code, body) + '. Your text is back in the box.');
      }
      label();
    });
  }

  // The mic: the phone listens and the hub writes it down (a dictation, polled); what's heard goes into the reply
  // box after what's there, to be read, fixed and sent like anything typed. Mic starts one, Stop ends it.
  var micb = document.getElementById('micb');
  var mic = null; // the dictation under way: {id, v, base (the box before it), stopping, send (Send pressed: send when it ends)}
  function micLabel(t, on) {
    if (micb.innerHTML !== t) micb.innerHTML = t;
    if (micb.className !== (on ? 'on' : '')) micb.className = on ? 'on' : '';
  }
  function micEnd(msg) {
    var send = mic && mic.send;
    mic = null;
    micLabel('Mic', false);
    draft(text.value);
    if (msg) toast(msg);
    if (send) sendNow(); else label();
  }
  function micStop(m) {
    if (m.stopping && m.id) return;
    m.stopping = true;
    micLabel('&hellip;', false);
    if (m.id) request('POST', '/api/mic/' + m.id + '/stop', {}, function () {}); // else once it has one
  }
  function micShow(d) {
    var said = d.text + (d.draft ? (d.text ? ' ' : '') + d.draft : '');
    var t = mic.base + (mic.base && said ? ' ' : '') + said;
    // The newest words in view: a box past six lines scrolls, and dictation adds at its end
    if (text.value !== t) { text.value = t; grow(); text.scrollTop = text.scrollHeight; }
    if (d.state === 'listening' && !mic.stopping) micLabel('Stop', true);
    if (d.state === 'failed') return micEnd(d.why || 'Dictation failed');
    if (d.state === 'done') return micEnd(said ? '' : 'Nothing was heard');
    mic.v = d.version;
  }
  function micPoll() {
    if (!mic) return;
    var m = mic;
    request('GET', '/api/mic/' + m.id + '?v=' + m.v, null, function (code, body) {
      if (mic !== m) return;
      if (code === 404) return micEnd('');
      if (code === 200) { var d = JSON.parse(body); if (!d.same) micShow(d); }
      if (mic === m) setTimeout(micPoll, 1000);
    });
  }
  if (micb) micb.onclick = function () {
    touched = new Date().getTime();
    if (mic) {
      if (mic.stopping || !mic.id) return;
      return micStop(mic);
    }
    var m = mic = {id: '', v: 0, base: text.value.replace(/\s+$/, ''), stopping: false};
    micLabel('&hellip;', false);
    request('POST', '/api/mic', {}, function (code, body) {
      if (mic !== m) return;
      if (code !== 200) return micEnd('No mic: ' + why(code, body));
      var d = JSON.parse(body);
      m.id = d.id;
      if (m.stopping) request('POST', '/api/mic/' + m.id + '/stop', {}, function () {}); // Send pressed while it started
      micShow(d);
      if (mic === m) setTimeout(micPoll, 700);
    });
  };

  // Earlier messages: a chat opens with its last few; this button above them fetches the page before.
  function showOlder(c) {
    if (olderEl && olderEl.parentNode) olderEl.parentNode.removeChild(olderEl);
    olderEl = null;
    older = c || null;
    if (!older) return;
    olderEl = document.createElement('p');
    olderEl.className = 'older';
    var b = document.createElement('button');
    b.innerHTML = 'Earlier messages';
    b.onclick = loadOlder;
    olderEl.appendChild(b);
    flow.insertBefore(olderEl, flow.firstChild);
  }
  function loadOlder() {
    olderEl.firstChild.innerHTML = 'Loading&hellip;';
    var g = gen;
    request('GET', chat + '?before=' + encodeURIComponent(older), null, function (code, body) {
      if (g !== gen) return;
      if (code !== 200) { olderEl.firstChild.innerHTML = 'Earlier messages'; return toast('Couldn\'t load earlier messages: ' + why(code, body)); }
      var d = JSON.parse(body), at = olderEl.nextSibling, before = flow.offsetHeight, top = page.scrollTop;
      add(d.items, at);
      showOlder(d.older);
      layout(false);
      page.scrollTop = top + flow.offsetHeight - before; // the page you were on stays put
    });
  }

  // The draft is kept, so leaving the chat never loses what you typed.
  function draft(value) {
    try {
      if (!chat) return '';
      if (value === undefined) return localStorage.getItem('draft:' + chat) || '';
      if (value) localStorage.setItem('draft:' + chat, value); else localStorage.removeItem('draft:' + chat);
    } catch (e) {}
    return '';
  }
  text.onblur = function () { draft(text.value); };

  // Two panes in one page: the chat list and a chat. ☰ shows the list, a chat in it opens in place; neither
  // reloads the page, and only the pane on screen asks the hub for anything.
  var listEl = document.getElementById('list');
  var view = chat ? 'chat' : 'list';
  var lpage = typeof PAGE === 'number' ? PAGE : 1, stamp = typeof STAMP === 'string' ? STAMP : '', ltimer = null, lbusy = false;
  function listPoll() {
    clearTimeout(ltimer);
    ltimer = null;
    if (view !== 'list' || lbusy) return;
    if (new Date().getTime() - touched > PAUSE_MS) { paused = true; return; }
    lbusy = true;
    var p = lpage;
    request('GET', '/api/list?p=' + p + '&stamp=' + encodeURIComponent(stamp), null, function (code, body) {
      lbusy = false;
      if (code === 200 && p === lpage) {
        var d = JSON.parse(body);
        if (!d.same) { stamp = d.stamp; listEl.innerHTML = d.html; }
      } else if (code !== 200 && !listEl.innerHTML) listEl.innerHTML = '<div class="chat"><div class="last">Couldn\'t list the chats: ' + why(code, body).replace(/</g, '&lt;') + '</div></div>';
      if (view === 'list') ltimer = setTimeout(listPoll, p === lpage ? 10000 : 0);
    });
  }
  function showList() {
    if (mic) { if (mic.id) request('POST', '/api/mic/' + mic.id + '/stop', {}, function () {}); mic.send = false; micEnd(''); } // leaving drops a pending Send; the text stays in the draft
    if (chat) draft(text.value);
    if (art) hideArt();
    view = 'list';
    clearTimeout(timer); timer = null; // the chat waits, unasked, until it's on screen again
    hideToast();
    // where you were, read before the pane hides (a hidden pane forgets it): at the end, or how far down
    if (page.style.display !== 'none') leftAt = {top: page.scrollTop, end: page.scrollTop >= end - 2};
    page.style.display = reply.style.display = 'none';
    listEl.style.display = 'block';
    document.title = 'Chats';
    if (window.history && history.replaceState) history.replaceState(null, '', lpage > 1 ? '/?p=' + lpage : '/');
    listPoll(); // a stamp makes it a few bytes when nothing changed
  }
  function showChat(c) {
    clearTimeout(ltimer); ltimer = null;
    view = 'chat';
    listEl.style.display = 'none';
    page.style.display = reply.style.display = '';
    if (c.api !== chat) return openChat(c);
    document.title = title || 'Chat';
    if (window.history && history.replaceState) history.replaceState(null, '', c.path);
    backTo(leftAt);
    changed = touched = new Date().getTime();
    paused = false;
    poll();
  }
  menub.onclick = function () { showList(); return false; };
  listEl.onclick = function (e) {
    e = e || window.event;
    var a = e.target || e.srcElement;
    while (a && a !== listEl && a.tagName !== 'A') a = a.parentNode;
    if (!a || a.tagName !== 'A') return;
    var href = a.getAttribute('href') || '', m;
    if (/^\/c\//.test(href)) {
      var name = a.getElementsByTagName('div')[0];
      showChat({path: href, api: '/api/chat/' + href.slice(3), title: name ? name.textContent || name.innerText : 'Chat'});
      return false;
    }
    if ((m = /^\/(?:\?p=(\d+))?$/.exec(href))) {
      lpage = Number(m[1] || 1);
      stamp = '';
      listEl.scrollTop = 0;
      if (window.history && history.replaceState) history.replaceState(null, '', href);
      listPoll();
      return false;
    }
  };
  // The last few chats opened stay on the page, as they were (their messages, where you were): going back to one
  // shows it at once, and its first check asks only for what came after (usually a few bytes: nothing new).
  var CHATS_KEPT = 10, kept = {}, keptOrder = []; // by API path; keptOrder newest first
  var leftAt = null; // where the chat on the page was scrolled when the list covered it: {top, end}
  function backTo(at) { // a chat shown again: at its end (and so at what's new) if you were, else where you were
    layout(false);
    if (at) page.scrollTop = at.end ? end : Math.min(at.top, end);
  }
  function keepChat() {
    if (!cursor) return; // never loaded: nothing to keep
    var f = document.createDocumentFragment();
    while (flow.firstChild) f.appendChild(flow.firstChild);
    var hc = document.getElementById('hintctx');
    kept[chat] = {f: f, cursor: cursor, state: state, title: title, seen: seen, older: older, olderEl: olderEl,
      statusEl: statusEl, statusMsg: statusMsg, queued: queued, at: leftAt, line: hc.getAttribute('data-t') || ''};
    for (var i = 0; i < keptOrder.length; i++) if (keptOrder[i] === chat) { keptOrder.splice(i, 1); break; }
    keptOrder.unshift(chat);
    while (keptOrder.length > CHATS_KEPT) delete kept[keptOrder.pop()];
  }
  function openChat(c) {
    keepChat();
    chat = c.api;
    gen++;
    var k = kept[chat];
    delete kept[chat]; // on screen now; kept again when you leave it
    for (var i = 0; i < keptOrder.length; i++) if (keptOrder[i] === chat) { keptOrder.splice(i, 1); break; }
    sending = false; inflight = false; again = false;
    if (k) {
      cursor = k.cursor; state = k.state; title = k.title; seen = k.seen; older = k.older; olderEl = k.olderEl;
      statusEl = k.statusEl; statusMsg = k.statusMsg; queued = k.queued;
      flow.innerHTML = '';
      flow.appendChild(k.f);
    } else {
      cursor = ''; state = ''; title = '';
      queued = []; seen = {}; older = null; olderEl = null; statusEl = null; statusMsg = '';
      flow.innerHTML = '<p class="note">Loading&hellip;</p>';
    }
    text.value = draft();
    document.title = title || c.title;
    setHint('hintname', title || c.title);
    setHint('hintctx', k ? k.line : '');
    if (window.history && history.replaceState) history.replaceState(null, '', c.path);
    grow();
    leftAt = null;
    if (k) { backTo(k.at); label(); } else layout();
    changed = touched = new Date().getTime();
    paused = false;
    poll();
  }

  if (!text.value) text.value = draft();
  window.onresize = function () { layout(false); };
  grow();
  layout();
  if (view === 'list') { page.style.display = reply.style.display = 'none'; ltimer = setTimeout(listPoll, 10000); } else {
    poll();
    try { if (localStorage.getItem('art')) showArt(localStorage.getItem('art')); } catch (e) {} // still open after a reload
  }
})();
