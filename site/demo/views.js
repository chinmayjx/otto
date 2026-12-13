import { icon, mountain } from './icons.js?v=22';
import { samples, preview, thumbnail } from './samples.js?v=22';

const shared = ['Chats', 'Artifacts', 'Browser', 'Schedules'];
const machineViews = ['Desktop', 'Files', 'Terminal', 'Status'];
export const machines = ['MacBook', 'Cloud', 'Linux'];
export const agents = ['Claude Code', 'Codex', 'Antigravity'];
export const text = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const items = (values, render) => values.map(render).join('');
const action = (name, label, glyph) =>
  `<button type="button" data-action="${name}" aria-label="${label}">${icon(glyph)}</button>`;
const dots = '<span class="menu-dots" aria-hidden="true">⋮</span>';

export function switcher(state) {
  const tiles = (names, host = '') => items(names, name => {
    const active = state.section === name && (!host || state.host === host);
    return `<button data-section="${name}" data-machine="${host}" aria-label="${name}${host ? ' on '+host : ''}"
      aria-pressed="${active}">${icon(name)}${name}</button>`;
  });
  return `<div class="tiles">${tiles(shared)}</div>` + items(machines, host =>
    `<section><h3>${host}</h3><div class="tiles">${tiles(machineViews, host)}</div></section>`);
}

export function newChat(host) {
  const choices = (name, names, selected) => items(names, (value, i) =>
    `<label><input type="radio" name="${name}" value="${i}" ${value === selected ? 'checked' : ''}><span>${value}</span></label>`);
  return `<form id="new-chat">
    <div class="sheet-head"><h3>New chat</h3>${action('cancel', 'Close', 'close')}</div>
    <fieldset><legend>Machine</legend>${choices('machine', machines, host || machines[0])}</fieldset>
    <fieldset><legend>Agent</legend>${choices('agent', agents, agents[0])}</fieldset>
    <label class="outlined">Folder<input name="folder" value="~/site" maxlength="60" autocomplete="off"></label>
    <label class="outlined">First message<textarea name="prompt" required maxlength="220" placeholder="What should it do?" rows="3"></textarea></label>
    <div class="demo-note">Simulated locally · No message is sent.</div>
    <button type="submit" aria-label="Start chat">${icon('send')}</button></form>`;
}

const byline = (chat, time) => `<div class="byline" data-agent="${chat.agent}">
  ${icon('agent')}<strong>${chat.agent}</strong><small>${time}</small></div>`;

function nextStep(chat, ran) {
  const {id, host} = chat;
  if (id === 'site') return `<p>${samples.site.detail}</p>
    <button class="deep-link" data-section="Desktop" data-machine="${host}" data-window="captcha">
      ${icon('Desktop')}Open ${host} desktop${icon('open')}</button>`;
  if (id === 'api') return `<p>${ran ? 'The larger test finished. No errors in 5,000 requests.' : samples.api.detail}</p>
    <button class="deep-link" data-action="review">
      ${icon('Terminal')}${ran ? 'View terminal output' : 'Review in Terminal'}${icon('open')}</button>`;
  return samples[id] ? `<p>${samples[id].detail}</p>` : '';
}

export function conversation(chat, fromSite, ran) {
  const sample = samples[chat.id];
  const id = sample ? chat.id : 'site';
  const artifact = samples[id];
  const follow = id === 'site' ? 'Ask Codex to check the API' : 'Show me the project files';
  return `<div class="agent-head"><div><strong>${text(chat.title)}</strong><small>${chat.agent} · ${chat.host}</small></div></div>
    <div class="exchange" role="log" aria-label="Messages">
      <p class="prompt">${fromSite ? '<small>Claude Code · MacBook</small>How fast is the routes API now?' : text(chat.prompt)}</p>
      ${byline(chat, fromSite || !sample ? 'Just now' : sample.time + ' ago')}
      <p>${sample?.reply || 'This is a local demo. Here’s a sample page to explore.'}</p>
      <button class="artifact-link" data-artifact="${id}">${thumbnail(id)}
        <span>${artifact.title}<small>${id === 'docs' ? 'Markdown' : 'HTML'} · v${artifact.versions}</small></span>${icon('open')}</button>
      ${nextStep(chat, ran)}
      ${chat.followedUp ? followUp(chat, follow) : ''}
    </div>
    ${sample && !chat.followedUp ? `<div class="agent-footer">
      <button data-action="follow">${follow}${icon('send')}</button>
    </div>` : ''}
  `;
}

function followUp(chat, prompt) {
  return `<p class="prompt">${prompt}</p>${byline(chat, 'Just now')}
    ${chat.id === 'site' ? `<p>I asked Codex on Cloud to time the routes API.</p>
      ${chat.waiting ? '<p class="waiting" tabindex="-1" role="status">Waiting for Codex…</p>' :
        `<button class="agent-reply" data-action="codex">
          <strong>Codex · Cloud</strong>
          <span>124&nbsp;ms median, down from 480&nbsp;ms.</span>
          <b>Open chat ${icon('open')}</b>
        </button>`}` :
      `<p>Here’s the project folder on ${chat.host}.</p>
      <button class="deep-link" data-action="project">${icon('Files')}~/${chat.folder}${icon('open')}</button>`}`;
}

const card = ([id, item]) => `<button class="artifact" data-artifact="${id}" data-public="${!!item.public}">
  ${thumbnail(id)}
  <strong>${item.title}</strong>
  <small>${id === 'docs' ? 'Markdown' : 'HTML'} · v${item.versions} · ${item.time}${item.public ? ' · Public' : ''}</small></button>`;

export function versionList(id) {
  const count = samples[id].versions;
  return items(Array.from({length: count}, (_,i) => count-i), v =>
    `<button data-version="${v}">Version ${v}${v === count ? ' · Latest' : ''}</button>`);
}

export const desktopWindows = [
  {id: 'captcha', app: 'Chrome', title: 'trails.example', glyph: 'Browser'},
  {id: 'emulator', app: 'Android Emulator', title: 'Trail guide', glyph: 'phone'},
  {id: 'permission', app: 'Keychain', title: 'Allow access', glyph: 'lock'},
];

export function desktopWindowList(active) {
  return items(desktopWindows, w => `<button class="win-item" data-window="${w.id}" aria-pressed="${w.id === active}">
    ${icon(w.glyph)}<span><strong>${w.app}</strong><small>${w.title}</small></span></button>`);
}

export function titleBar(state) {
  const {section, artifact, version, consoleTab, desktopWin} = state;
  if (artifact) return `<button class="title-block" data-action="versions"><strong>${samples[artifact].title}</strong>
    <small>${samples[artifact].public ? 'Public · ' : ''}v${version} ${icon('down')}</small></button>${action('home','All artifacts','home')}${dots}`;
  switch (section) {
    case 'Browser': return `<span class="address">trails.example</span>
      <span class="tab-count" aria-hidden="true">1</span>${dots}`;
    case 'Files': return action('up','Up one folder','up') + action('home','Home folder','home') + action('hidden','Show hidden files','eye');
    case 'Terminal': return `<button class="address" data-action="windows"><span>${consoleTab}</span>${icon('down')}</button>`;
    case 'Desktop': {
      const win = desktopWindows.find(w => w.id === desktopWin) || desktopWindows[0];
      return `<button class="address" data-action="windows" aria-label="Switch desktop window, ${win.app}"><span>${win.app}</span>${icon('down')}</button>`;
    }
    default: return '';
  }
}

function filesFor(host, chats) {
  return chats.filter(c => c.host === host && samples[c.id]);
}

function desktop(win) {
  if (win === 'emulator') {
    return `<div class="desk">
      <div class="emu-window" role="img" aria-label="Android Emulator running the Trail guide debug build in offline mode">
        <div class="window-bar"><i></i><span>Pixel 9 · API 35</span></div>
        <div class="emu-screen">
          <div class="emu-top"><b>${mountain} Trail guide</b><span>Offline</span></div>
          <svg class="emu-map" viewBox="0 0 220 142" aria-hidden="true">
            <rect width="220" height="142" fill="#e9f0e4" stroke="none"/>
            <path d="M-10 38Q52 14 114 36T230 26M-10 74Q62 48 128 70T230 58M-10 112Q70 86 142 108T230 96" stroke="#c8dac2" stroke-width="1.5"/>
            <path d="M24 128Q66 106 88 84T144 58T186 24" stroke="#85a892" stroke-width="12" opacity=".28"/>
            <path d="M32 116Q62 84 96 80T148 54T182 32" stroke="#c64a22" stroke-width="3" stroke-dasharray="5 5"/>
            <circle cx="32" cy="116" r="5" fill="#17735c" stroke="#fff" stroke-width="2"/>
            <circle cx="182" cy="32" r="6" fill="#c64a22" stroke="#fff" stroke-width="2"/>
          </svg>
          <div class="emu-card">
            <small>SAVED ROUTE</small>
            <strong>Pine Valley loop</strong>
            <p>6.2 km · 2 hr 10m · 310 m</p>
          </div>
        </div>
      </div>
    </div>`;
  }
  if (win === 'permission') {
    return `<div class="desk desk-dialog">
      <div class="os-dialog" role="img" aria-label="Operating system dialog asking permission for git to use a saved GitHub key">
        <span class="os-badge">${icon('lock')}</span>
        <strong>Allow Keychain access?</strong>
        <p>“git” wants to use your saved <b>github.com</b> key to push this branch.</p>
        <div class="os-actions"><span>Deny</span><span class="primary">Allow</span></div>
      </div>
    </div>`;
  }
  return `<div class="desk">
    <div class="map-window" role="img" aria-label="A desktop browser waiting for a CAPTCHA before downloading the Pine Valley trail map">
      <div class="window-bar"><i></i><span>trails.example</span>${dots}</div>
      <div class="map-download">
        <strong>${mountain}Trail guide</strong>
        <p>Complete this check to download the Pine Valley trail map.</p>
        <div class="captcha">
          I’m not a robot
          <small><svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M12 1 22 5v6q0 7-10 12Q2 18 2 11V5Z" fill="#4778bd" stroke="none"/>
            <path d="m7 12 3.5 3.5L17 9" stroke="white" stroke-width="2.2"/>
          </svg>CAPTCHA</small>
        </div>
      </div>
    </div>
  </div>`;
}

function machineStatus(host, count) {
  const {system, uptime, cores, cpu, memory, disk} = {
    MacBook: {system: 'macOS', uptime: '2d 4h', cores: 10, cpu: 13, memory: [6.6, 16], disk: [123, 512]},
    Cloud: {system: 'Ubuntu', uptime: '6d 8h', cores: 4, cpu: 22, memory: [4, 8], disk: [33, 100]},
    Linux: {system: 'Fedora', uptime: '1d 7h', cores: 8, cpu: 31, memory: [18.9, 32], disk: [108, 256]},
  }[host];
  const percent = ([used, total]) => Math.round(used / total * 100);
  // Each sample ends at the reading displayed above the graph.
  const trace = (name, value, offsets) => {
    const points = offsets.map((n,i) => `${i * 8},${100 - value - n}`).join(' ');
    return `<g class="${name}"><polyline points="${points}"/><circle cx="240" cy="${100-value}" r="3"/></g>`;
  };
  return `<article class="machine-status">
    <header><h3>${host}</h3><span>Online</span></header>
    <p>${system} · ${cores} cores · Up ${uptime}</p>
    <section class="activity">
      <div class="readings">
        <div class="cpu">CPU<strong>${cpu}%</strong></div>
        <div class="memory">Memory<strong>${percent(memory)}%</strong></div>
        <div>Chats<strong>${count}</strong></div>
      </div>
      <svg viewBox="-4 -4 248 108" role="img" aria-label="CPU and memory usage over the last 30 minutes">
        <path d="M0 25H240 M0 50H240 M0 75H240 M0 100H240" stroke="#36363d" stroke-width="1" stroke-dasharray="2 4"/>
        ${trace('memory', percent(memory), [-8,-7,-7,-6,-4,-4,-5,-5,-3,-3,-3,-3,-5,-6,-4,-4,-2,2,2,0,0,-1,-1,-2,-2,0,1,1,1,-1,0])}
        ${trace('cpu', cpu, [-5,-6,3,0,5,32,22,29,4,7,1,-4,-2,13,4,1,-1,16,51,32,34,20,9,13,-4,1,3,18,9,3,0])}
      </svg>
      <div class="chart-labels"><span>30 min ago</span><span>Now</span></div>
    </section>
    ${[['Memory', memory], ['Disk', disk]].map(([label, pair]) => `
      <section class="capacity"><div>${label}<span>${pair.join(' / ')} GB</span></div>
        <div class="track"><i style="width:${percent(pair)}%"></i></div>
      </section>`).join('')}
  </article>`;
}

function benchmark(ran) {
  return `<div class="shell benchmark">
    <p>Cloud · ~/api</p>
    <pre><b>$</b> npm run bench -- -n 5000${ran ? '' : '▍'}</pre>
    ${ran ? `<pre>GET /routes\n\nRequests     5,000\nErrors           0\nMedian      126 ms\n\n<b>✓ Test complete</b>\n\n$ ▍</pre>` :
      `<div class="review">
        <strong>Review command</strong>
        <p>Run 5,000 requests against the test API on Cloud?</p>
        <button data-action="run-sample">Press Enter ${icon('enter')}</button>
        <small>Demo only · No requests are sent</small>
      </div>`}
  </div>`;
}

export function content(state, chats) {
  const {section, host, artifact, folder, showHidden, file, route, version, consoleTab, building} = state;
  if (artifact) return preview(artifact, version, route);
  const files = filesFor(host, chats);
  switch (section) {
    case 'Browser': return preview('site', samples.site.versions, state.browserRoute);
    case 'Artifacts': return `<div class="lookup"><label><svg><use href="#search"/></svg><input type="search" aria-label="Search artifacts" placeholder="Search artifacts"></label>
      <button data-action="public" aria-pressed="false">Public</button></div>
      <div class="art-grid">${items(Object.entries(samples), card)}</div><p class="nothing" hidden>Nothing matches.</p>`;
    case 'Files': {
      if (file) return `<button class="folder-path" data-action="up">← &nbsp; ${file}</button><pre>${file === 'build.log' ? buildLog : file === '.gitignore' ? 'node_modules/\ndist/' : '# Trail guide\n\nRun npm test to check the project.'}</pre>`;
      const folders = [...new Set(files.map(c => c.folder))];
      return `<div class="folder-path">~/${folder}</div><div class="entries">` +
        (folder ? items(files.filter(c => c.folder === folder), c =>
          `<button data-artifact="${c.id}">${icon('file')}${samples[c.id].title}.${c.id === 'docs' ? 'md' : 'html'}</button>`) :
          items(folders, name => `<button data-folder="${name}">${icon('Files')}${name}</button>`)) +
        items([...(showHidden ? ['.gitignore'] : []),'README.md','build.log'], name =>
          `<button data-file="${name}">${icon('file')}${name}</button>`) + '</div>';
    }
    case 'Terminal':
      if (consoleTab === 'otto') return benchmark(state.ran);
      return `<div class="shell"><pre><b>~/${files[0].folder}</b> $ ${consoleTab === 'logs' ? 'tail build.log\n'+buildLog : building ? 'npm run build\n'+buildLog : 'npm test\n\n✓ Route search   8/8\n✓ Offline maps  10/10\n✓ Trail sync     6/6\n\n24 passed · 0 failed'}\n\n$ ▍</pre>
      ${consoleTab !== 'logs' ? `<button data-action="build">${building ? 'Run sample tests' : 'Run sample build'}</button>` : ''}</div>`;
    case 'Desktop': return desktop(state.desktopWin);
    case 'Status': return machineStatus(host, chats.filter(c => c.host === host).length);
    case 'Schedules': return `<div class="cards"><h3>Schedules</h3>
      <section><small>Every weekday · 09:00</small>Summarize overnight test failures.<small>Cloud · Codex</small></section>
      <section><small>Friday · 16:00</small>Draft this week’s release notes.<small>MacBook · Claude Code</small></section></div>`;
  }
}
const buildLog = 'Compiling…\nPackaging…\n\nBUILD SUCCESSFUL';
