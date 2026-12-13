import { icon } from './icons.js?v=22';
import { samples, routes } from './samples.js?v=22';
import {
  machines, agents, switcher, newChat, conversation,
  titleBar, content, versionList, desktopWindowList, text,
} from './views.js?v=22';

export function init(phone) {
  const $ = selector => phone.querySelector(selector);
  const screen = $('.screen');
  const workspace = $('.workspace');
  const button = $('#switch');
  const handle = $('#handle');
  const inbox = $('#inbox');
  const query = $('#query');
  const list = $('.threads');
  const filters = [...phone.querySelectorAll('.filters button')];
  const bar = document.createElement('div');
  bar.className = 'tools';
  $('.toolbar').append(bar);
  const page = document.createElement('div');
  page.className = 'section-page';
  workspace.append(page);
  page.hidden = true;
  screen.insertAdjacentHTML('beforeend', `
    <section class="agent" aria-label="Sample agent conversation" hidden></section>
    <div class="shade" hidden><div class="sheet" role="dialog" aria-modal="true"></div></div>`);
  const agent = $('.agent');
  const shade = $('.shade');
  const sheet = $('.sheet');

  const chats = [...phone.querySelectorAll('.row')].map(row => {
    const {chat: id, host} = row.dataset;
    return {
      id, host, row, title: row.querySelector('strong').textContent,
      agent: row.querySelector('b').textContent, folder: samples[id].folder,
      prompt: samples[id].prompt, reply: samples[id].reply,
      group: row.closest('.group').querySelector('h3').textContent,
    };
  });
  let current = chats[0];
  let filter = '';
  let origin;
  let menu;
  let agentChat;
  let fromSite = false;
  let parked;
  let returnHintShown = false;
  let returnHelp;
  // The second screen and the agent are separate surfaces. Hiding a surface
  // leaves its view, search, scroll position and selected version intact.
  const state = {
    section: 'Chats', host: '', artifact: '', version: 1, route: 0, browserRoute: 0,
    folder: '', showHidden: false, file: '', consoleTab: 'main', desktopWin: 'captcha', building: false, ran: false,
  };
  const focus = el => el?.focus({preventScroll: true});

  function filterChats() {
    const term = query.value.toLowerCase().trim();
    const matches = chats.filter(chat => (!filter || filter === chat.host) &&
      [chat.title, chat.folder, chat.agent, chat.host, chat.prompt, chat.reply].some(s => s?.toLowerCase().includes(term)));
    const groups = term ? ['Results'] : ['Live', 'Today & yesterday'];
    list.querySelectorAll('.group').forEach(group => group.remove());
    for (const name of groups) {
      const rows = matches.filter(c => term || c.group === name);
      if (!rows.length) continue;
      const group = document.createElement('div');
      group.className = 'group';
      const heading = document.createElement('h3');
      heading.textContent = name;
      if (term || name === 'Live') heading.dataset.count = rows.length;
      group.append(heading);
      for (const {row} of rows) {
        row.querySelector('small').hidden = !!filter;
        group.append(row);
      }
      list.append(group);
    }
    $('#empty').hidden = matches.length > 0;
    list.scrollTop = 0;
    for (const chip of filters) {
      const host = chip.dataset.host || '';
      chip.setAttribute('aria-pressed', host === filter);
      chip.dataset.count = chats.filter(c => !host || c.host === host).length;
    }
  }

  function showAgent(show) {
    workspace.hidden = show;
    workspace.classList.toggle('showing', !show);
    agent.hidden = !show;
    screen.classList.toggle('over-chat', show);
    handle.setAttribute('aria-label', show ? 'Open Chats' : 'Return to agent chat');
    if (show) {
      if (agentChat !== current) {
        agent.innerHTML = conversation(current, fromSite, state.ran);
        agentChat = current;
        $('.exchange').scrollTop = 0;
        if (current.followedUp) $('.exchange').scrollTop = $('.exchange').scrollHeight;
      }
      focus(agent.querySelector(current.followedUp ? '.agent-reply, [data-action="project"], .waiting' : '.artifact-link'));
    } else {
      focus(state.section === 'Chats' && current.row.isConnected ? current.row : button);
    }
  }

  function openChat(id, linked = false) {
    current = chats.find(chat => chat.id === id);
    fromSite = linked;
    agentChat = null;
    showAgent(true);
  }

  function followUp(chat) {
    chat.followedUp = true;
    if (chat.id === 'site') {
      // This round trip is entirely local. A late reply must never open a chat.
      chat.waiting = true;
      setTimeout(() => {
        chat.waiting = false;
        if (agentChat !== chat) return;
        agentChat = null;
        if (!agent.hidden) showAgent(true);
      }, 1250);
    }
    agentChat = null;
    showAgent(true);
  }

  function dismissReturnHelp() {
    if (!returnHelp) return;
    returnHelp.remove();
    returnHelp = null;
    workspace.inert = false;
  }

  function showReturnHelp() {
    if (returnHintShown || returnHelp) return;
    returnHintShown = true;
    workspace.inert = true;
    returnHelp = document.createElement('button');
    returnHelp.type = 'button';
    returnHelp.className = 'demo-help return-help';
    returnHelp.setAttribute('aria-label', 'Tap the handle to go back to the chat. Tap anywhere to continue.');
    returnHelp.innerHTML = `<span class="guide-handle">
        <em>Tap the handle<br>to go back to the chat</em>
        <svg aria-hidden="true" viewBox="0 0 52 48"><path d="M2 42Q38 40 47 5m-12 9 12-9 3 14"/></svg>
      </span>
      <span class="guide-start">Tap anywhere to continue</span>`;
    returnHelp.addEventListener('click', event => {
      event.stopPropagation();
      dismissReturnHelp();
      focus(button);
    });
    screen.append(returnHelp);
    focus(returnHelp);
  }

  function render() {
    const {section, host, artifact} = state;
    const inChats = section === 'Chats';
    const fromAgent = !agent.hidden;
    button.innerHTML = icon(section) + (host ? `<span>${host}</span>` : '') + icon('down');
    button.lastElementChild.classList.add('chevron');
    button.setAttribute('aria-label', 'Switch the views, '+section+(host ? ' on '+host : ''));
    bar.innerHTML = titleBar(state);
    inbox.hidden = !inChats;
    page.hidden = inChats;
    page.dataset.view = section;
    page.setAttribute('aria-label', section);
    page.innerHTML = inChats ? '' : content(state, chats);
    page.scrollTop = 0;
    if (fromAgent) {
      showAgent(false);
      if (!inChats) showReturnHelp();
    }
  }

  function select(section, host = '', folder, consoleTab = 'main') {
    // As in Screen.openSection, leaving a viewer parks it. Picking Artifacts
    // from inside its own viewer goes back to the grid instead.
    if (state.artifact && section !== 'Artifacts') {
      const {artifact, version, route} = state;
      parked = {artifact, version, route};
    }
    if (section === 'Files' && (state.host !== host || folder)) {
      state.folder = folder || '';
      state.file = '';
    }
    if (section === 'Terminal') state.consoleTab = consoleTab;
    Object.assign(state, {section, host, artifact: ''});
    if (section === 'Artifacts' && parked) {
      Object.assign(state, parked);
      parked = null;
    }
    render();
    if (!returnHelp) focus(button);
  }

  function openArtifact(id, version = samples[id].versions) {
    parked = null;
    Object.assign(state, {section: 'Artifacts', host: '', artifact: id, version, route: 0});
    render();
    if (!returnHelp) focus(button);
  }

  function closeSheet() {
    if (!menu) return;
    button.setAttribute('aria-expanded', 'false');
    shade.hidden = true;
    sheet.replaceChildren();
    workspace.inert = handle.inert = false;
    menu = '';
    focus(origin);
  }

  function openSheet(kind, title, markup, trigger) {
    origin = trigger;
    menu = kind;
    sheet.dataset.kind = kind;
    sheet.setAttribute('aria-label', title);
    sheet.innerHTML = markup;
    shade.hidden = false;
    if (kind === 'switcher') button.setAttribute('aria-expanded', 'true');
    workspace.inert = handle.inert = true;
    focus(sheet.querySelector('[aria-pressed="true"],button'));
  }

  function openSwitcher() {
    openSheet('switcher','Switch section', switcher(state), button);
  }

  function filterArtifacts() {
    const term = page.querySelector('input').value.trim().toLowerCase();
    const onlyPublic = $('[data-action="public"]').getAttribute('aria-pressed') === 'true';
    for (const item of page.querySelectorAll('.artifact')) {
      item.hidden = (onlyPublic && item.dataset.public !== 'true') || !item.textContent.toLowerCase().includes(term);
    }
    $('.nothing').hidden = !!page.querySelector('.artifact:not([hidden])');
  }

  function click(target) {
    if (target === shade) return closeSheet();
    const b = target.closest('button');
    if (!b || (b.type === 'submit' && b.form)) return;
    const data = b.dataset;
    if (b === button) return openSwitcher();
    if (b === handle) {
      dismissReturnHelp();
      if (!agent.hidden) return select('Chats');
      return showAgent(true);
    }
    if (b === $('#start')) return openSheet('new', 'New chat', newChat(filter), b);
    if (b.closest('.filters')) {
      filter = filter === data.host ? '' : data.host || '';
      return filterChats();
    }
    if (data.chat) return openChat(data.chat);
    if (menu) closeSheet();
    if (data.section) {
      if (data.window) state.desktopWin = data.window;
      return select(data.section, data.machine);
    }
    if (data.window) state.desktopWin = data.window;
    if (data.artifact) return openArtifact(data.artifact);
    if (data.version) return openArtifact(state.artifact, Number(data.version));
    if (data.folder) state.folder = data.folder;
    if (data.file) state.file = data.file;
    if (data.console) state.consoleTab = data.console;
    switch (data.action) {
      case 'cancel': return;
      case 'follow': return followUp(current);
      case 'codex': return openChat('api', true);
      case 'review':
        select('Terminal', current.host, undefined, 'otto');
        if (!returnHelp) focus($('[data-action="run-sample"]') || button);
        return;
      case 'run-sample':
        state.ran = true;
        agentChat = null;
        break;
      case 'project': return select('Files', current.host, current.folder);
      case 'route': {
        const key = state.artifact ? 'route' : 'browserRoute';
        state[key] = (state[key] + 1) % routes.length;
        break;
      }
      case 'versions': return openSheet('options', 'Versions', versionList(state.artifact), b);
      case 'windows': return openSheet('options', 'Windows', state.section === 'Desktop'
        ? desktopWindowList(state.desktopWin)
        : '<button data-console="main">main</button><button data-console="logs">logs</button>' +
          (state.host === 'Cloud' ? '<button data-console="otto">otto</button>' : ''), b);
      case 'up': if (state.file) state.file = ''; else state.folder = ''; break;
      case 'hidden': state.showHidden = !state.showHidden; break;
      case 'home':
        if (state.artifact) return select('Artifacts');
        state.folder = state.file = '';
        break;
      case 'public':
        b.setAttribute('aria-pressed', b.getAttribute('aria-pressed') !== 'true');
        return filterArtifacts();
      case 'build': state.building = !state.building; break;
    }
    render();
    focus(data.action ? $(`[data-action="${data.action}"]`) : button);
  }
  phone.addEventListener('click', event => click(event.target));
  query.addEventListener('input', filterChats);
  if (query.value) filterChats();
  page.addEventListener('input', filterArtifacts);
  sheet.addEventListener('submit', e => {
    e.preventDefault();
    const form = new FormData(e.target);
    const prompt = form.get('prompt').trim();
    if (!prompt) return focus(e.target.elements.prompt);
    const host = machines[form.get('machine')];
    const index = form.get('agent');
    const id = 'local-' + chats.length;
    const row = document.createElement('button');
    row.className = 'row';
    row.dataset.host = host;
    row.dataset.chat = id;
    row.innerHTML = `<strong>${text(prompt)}</strong><small>${host}</small>
      <b class="${['claude','codex','agy'][index]}">${agents[index]}</b><span class="live">Live</span>`;
    current = {row, id, host, title: prompt, agent: agents[index], prompt, folder: form.get('folder'), group: 'Live'};
    fromSite = false;
    chats.unshift(current);
    query.value = filter = '';
    filterChats();
    closeSheet();
    showAgent(true);
  });

  phone.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      if (returnHelp) { dismissReturnHelp(); focus(button); }
      else if (menu) closeSheet();
      else if (!agent.hidden || state.section !== 'Chats') select('Chats');
      else if (query.value) { query.value = ''; filterChats(); }
    }
    if (menu && event.key === 'Tab') {
      const choices = [...sheet.querySelectorAll('button,input:checked,input:not([type=radio]),textarea')];
      if (event.shiftKey && event.target === choices[0] || !event.shiftKey && event.target === choices.at(-1)) {
        event.preventDefault();
        focus(event.shiftKey ? choices.at(-1) : choices[0]);
      }
    }
  });
  document.addEventListener('pointerdown', event => {
    if (menu && !phone.contains(event.target)) closeSheet();
  });

  // Match Android OverlayService's pill scale pulse on press/release.
  let handleDown = 0;
  let handleTimer;
  handle.addEventListener('pointerdown', () => {
    clearTimeout(handleTimer);
    handleDown = performance.now();
    handle.classList.add('pressed');
  });
  const releaseHandle = () => {
    const left = Math.max(0, 90 - (performance.now() - handleDown));
    clearTimeout(handleTimer);
    handleTimer = setTimeout(() => handle.classList.remove('pressed'), left);
  };
  handle.addEventListener('pointerup', releaseHandle);
  handle.addEventListener('pointercancel', releaseHandle);
  handle.addEventListener('pointerleave', releaseHandle);

  // Android's title also supports pressing, dragging into the panel and
  // releasing on a tile. A short tap still works as a normal button click.
  let press;
  button.addEventListener('pointerdown', e => {
    if (e.button === 0) press = {id:e.pointerId, y:e.clientY};
  });
  document.addEventListener('pointermove', e => {
    if (e.pointerId !== press?.id || !e.buttons) return;
    if (!menu && e.clientY - press.y > 6) openSwitcher();
    if (menu !== 'switcher') return;
    sheet.querySelector('.hot')?.classList.remove('hot');
    document.elementFromPoint(e.clientX, e.clientY)?.closest('.tiles button')?.classList.add('hot');
  });
  document.addEventListener('pointerup', e => {
    if (e.pointerId !== press?.id) return;
    press = null;
    if (menu === 'switcher') {
      const tile = document.elementFromPoint(e.clientX, e.clientY)?.closest('.tiles button');
      if (tile) click(tile);
    }
  });
  document.addEventListener('pointercancel', () => { press = null; });
}
