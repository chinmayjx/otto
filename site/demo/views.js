import { icon } from './icons.js';
import { samples, preview } from './samples.js';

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

export function conversation(chat) {
  const sample = samples[chat.id];
  const artifact = sample || samples.site;
  return `<div class="agent-head">${action('inbox','Return to Chats','back')}<div><strong>${text(chat.title)}</strong><small>${chat.agent} · ${chat.host}</small></div></div>
    <div class="exchange" role="log" aria-label="Messages">
      <p class="prompt">${text(chat.prompt)}</p>
      <strong>${chat.agent}</strong>
      <p>${sample?.reply || 'This is a local demo. Here’s a sample page to try in Otto’s artifact viewer.'}</p>
      <button class="artifact-link" data-artifact="${sample ? chat.id : 'site'}">${artifact.title} ↗</button>
      ${sample ? `<p>${sample.detail}</p>` : ''}
      <p class="timestamp">${sample ? sample.time + ' ago' : 'Just now'}</p>
      ${chat.followedUp ? followUp(chat) : ''}
    </div>
    <div class="agent-footer">
      ${sample && !chat.followedUp ? `<button data-action="follow">Show me the project files${icon('send')}</button>Try a sample follow-up` : 'Sample conversation'}
    </div>`;
}

function followUp(chat) {
  return `<p class="prompt">Show me the project files</p>
    <strong>${chat.agent}</strong>
    <p>Here’s the project folder on ${chat.host}.</p>
    <button class="artifact-link" data-action="project">~/${chat.folder} ↗</button>`;
}

const card = ([id, item]) => `<button class="artifact" data-artifact="${id}" data-public="${!!item.public}">
  <span class="thumb thumb-${id}">${id === 'site' ? '' : item.title}</span>
  <strong>${item.title}</strong>
  <small>${id === 'docs' ? 'Markdown' : 'HTML'} · v${item.versions} · ${item.time}${item.public ? ' · Public' : ''}</small></button>`;

export function versionList(id) {
  const count = samples[id].versions;
  return items(Array.from({length: count}, (_,i) => count-i), v =>
    `<button data-version="${v}">Version ${v}${v === count ? ' · Latest' : ''}</button>`);
}

export function titleBar(state) {
  const {section, host, artifact, version, consoleTab} = state;
  if (artifact) return `<button class="title-block" data-action="versions"><strong>${samples[artifact].title}</strong>
    <small>${samples[artifact].public ? 'Public · ' : ''}v${version} ▾</small></button>${action('home','All artifacts','home')}${dots}`;
  switch (section) {
    case 'Browser': return `<span class="address">trails.example</span>
      <span class="tab-count" aria-hidden="true">1</span>${dots}`;
    case 'Files': return action('up','Up one folder','up') + action('home','Home folder','home') + action('hidden','Show hidden files','eye');
    case 'Terminal':
    case 'Desktop': return `<button class="address" data-action="windows">${section === 'Terminal' ? consoleTab : host+' desktop'} ${icon('down')}</button>`;
    default: return '';
  }
}

function filesFor(host, chats) {
  return chats.filter(c => c.host === host && samples[c.id]);
}

function desktop() {
  return `<div class="desk">
    <div class="map-window" role="img" aria-label="A desktop browser waiting for a CAPTCHA before downloading the Pine Valley trail map">
      <div class="window-bar"><i></i><span>trails.example</span>${dots}</div>
      <div class="map-download">
        <strong>
          <svg viewBox="0 0 32 24" aria-hidden="true">
            <circle cx="23" cy="6" r="5" fill="#ed713b" stroke="none"/>
            <path d="M1 21 12 3l11 18H1Zm18-7 4-5 8 12h-8M8 10l4 3 4-3"/>
          </svg>Trail guide
        </strong>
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
    case 'Terminal': return `<div class="shell"><pre><b>~/${files[0].folder}</b> $ ${consoleTab === 'logs' ? 'tail build.log\n'+buildLog : building ? 'npm run build\n'+buildLog : 'npm test\n\n✓ Route search   8/8\n✓ Offline maps  10/10\n✓ Trail sync     6/6\n\n24 passed · 0 failed'}\n\n$ ▍</pre>
      ${consoleTab !== 'logs' ? `<button data-action="build">${building ? 'Run sample tests' : 'Run sample build'}</button>` : ''}</div>`;
    case 'Desktop': return desktop();
    case 'Status': return `<div class="cards"><h3>${host}</h3><p class="online">● &nbsp; Online</p>
      ${items(['CPU','Memory','Disk'], (label,i) => {
        const usage = [13,41,24][i] + machines.indexOf(host)*9;
        return `<section>${label} · ${usage}%<meter max="100" value="${usage}"></meter></section>`;
      })}</div>`;
    case 'Schedules': return `<div class="cards"><h3>Schedules</h3>
      <section><small>Every weekday · 09:00</small>Summarize overnight test failures.<small>Cloud · Codex</small></section>
      <section><small>Friday · 16:00</small>Draft this week’s release notes.<small>MacBook · Claude Code</small></section></div>`;
  }
}
const buildLog = 'Compiling…\nPackaging…\n\nBUILD SUCCESSFUL';
