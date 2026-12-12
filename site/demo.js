// Local examples only. Nothing in this preview contacts a machine or an agent.
const inbox = document.querySelector('#inbox');
const sample = document.querySelector('#sample');
const query = document.querySelector('#query');
const filters = document.querySelectorAll('.filters button');
const tabs = document.querySelectorAll('.tabs button');
const groups = inbox.querySelectorAll('.group');
const find = document.querySelector('#find');
const start = document.querySelector('#start');
let machine = 'All';

function select(buttons, active) {
  for (const button of buttons) button.setAttribute('aria-pressed', button === active);
}

function updateCounts() {
  const rows = inbox.querySelectorAll('.row');
  for (const filter of filters) {
    const host = filter.dataset.host;
    filter.dataset.count = [...rows].filter(row => !host || row.dataset.host === host).length;
  }
}
updateCounts();

function filterChats() {
  const term = query.value.trim().toLowerCase();
  for (const group of groups) {
    for (const row of group.querySelectorAll('.row')) {
      const {host, folder} = row.dataset;
      row.querySelector('small').hidden = machine !== 'All';
      const matches = [folder, row.textContent].some(text => text.toLowerCase().includes(term));
      row.hidden = (machine !== 'All' && machine !== host) || !matches;
    }
    const visible = group.querySelectorAll('.row:not([hidden])');
    if (group === groups[0]) group.querySelector('h3').dataset.count = visible.length;
    group.hidden = !visible.length;
    visible.forEach((row, i) => {
      row.classList.toggle('first', i === 0);
      row.classList.toggle('last', i === visible.length - 1);
    });
  }
  document.querySelector('#empty').hidden = !!inbox.querySelector('.row:not([hidden])');
}

for (const filter of filters) {
  filter.onclick = () => {
    machine = machine === filter.dataset.host ? 'All' : filter.dataset.host || 'All';
    select(filters, machine === 'All' ? filters[0] : filter);
    filterChats();
  };
}
filterChats();
find.onclick = () => {
  query.hidden = !query.hidden;
  find.setAttribute('aria-expanded', !query.hidden);
  query.value = '';
  if (!query.hidden) query.focus();
  filterChats();
};
query.oninput = filterChats;
query.onkeydown = event => {
  if (event.key === 'Escape') {
    find.click();
    find.focus();
  }
};

function openInbox(origin) {
  inbox.hidden = false;
  sample.hidden = true;
  sample.replaceChildren();
  select(tabs, tabs[0]);
  if (origin) origin.focus({preventScroll: true});
}

function show(title, markup, back) {
  inbox.hidden = true;
  sample.hidden = false;
  sample.innerHTML = (back ? '<button class="back">← Chats</button>' : '') + '<h2></h2>' + markup;
  sample.querySelector('h2').textContent = title;
  if (back) sample.querySelector('.back').onclick = () => openInbox(back);
  sample.parentElement.scrollTop = 0;
  sample.focus({preventScroll: true});
}

function openChat(row) {
  const name = row.querySelector('b').textContent;
  const {host, folder} = row.dataset;
  show(row.querySelector('strong').textContent, `
    <p>${host} · ${name}<br>~/${folder}</p>
    <p class="message"></p>
    <p>In Otto, this link opens the session in the agent’s own app.</p>
    <button class="sample-action">View sample files →</button>`, row);
  sample.querySelector('.message').textContent = row.dataset.reply;
  sample.querySelector('.sample-action').onclick = () => tabs[1].click();
}
inbox.addEventListener('click', event => {
  const row = event.target.closest('.row');
  if (row) openChat(row);
});

start.onclick = () => {
  show('New chat', `
    <form>
      <label>Machine<select name="host"><option>MacBook</option><option>Cloud</option><option>Linux</option></select></label>
      <label>Agent<select name="agent"><option>Claude Code</option><option>Codex</option><option>Antigravity</option></select></label>
      <label>Folder<select name="folder"><option>site</option><option>api</option><option>app</option><option>docs</option></select></label>
      <input name="prompt" aria-label="First message" placeholder="What should the agent do?" required maxlength="120" pattern=".*\\S.*">
      <button class="sample-action">Start demo chat</button>
    </form><p>Only in this preview. Refresh to reset.</p>`, start);
  const form = sample.querySelector('form');
  if (machine !== 'All') form.elements.host.value = machine;
  form.onsubmit = event => {
    event.preventDefault();
    const {host, agent, folder, prompt} = form.elements;
    const row = inbox.querySelector('.row').cloneNode(true);
    row.querySelector('strong').textContent = prompt.value.trim();
    row.dataset.host = host.value;
    row.dataset.folder = folder.value;
    row.querySelector('small').textContent = host.value;
    const badge = row.querySelector('b');
    badge.textContent = agent.value;
    badge.className = ['claude', 'codex', 'agy'][agent.selectedIndex];
    row.dataset.reply = 'Your demo chat is ready. On a connected machine, the agent would start work in the folder you picked.';
    groups[0].querySelector('h3').after(row);
    query.value = '';
    updateCounts();
    filters[0].click();
    openInbox(row);
    sample.parentElement.scrollTop = 0;
  };
};

const files = {
  'tests.html': 'Android build\n24 tests passed · 0 failures\n\n✓ Sign in\n✓ Open a project\n✓ Restore the last session',
  'release.md': 'Release notes\n\n• Keyboard shortcuts for search\n• Improved dark mode contrast',
  'build.log': 'Compiling app…\nPackaging app…\nBUILD SUCCESSFUL'
};
function showFiles() {
  show('Files', '<p>Linux · ~/app/reports</p>');
  for (const [name, text] of Object.entries(files)) {
    const button = document.createElement('button');
    button.className = 'row';
    button.textContent = name;
    button.onclick = () => {
      show(name, '<p></p><button class="sample-action">← Files</button>');
      sample.querySelector('p').textContent = text;
      sample.querySelector('button').onclick = showFiles;
    };
    sample.append(button);
  }
}
function showTerminal() {
  show('Terminal', `<p>Linux · ~/app</p><pre>$ npm test\n\n24 passed · 0 failed\n$ ▍</pre>
    <button class="sample-action">Run sample build</button><p>Simulated output. No commands run.</p>`);
  const button = sample.querySelector('button');
  button.onclick = () => {
    sample.querySelector('pre').textContent = '$ npm run build\n\n' + files['build.log'] + '\n$ ▍';
    button.textContent = 'Back to tests';
    button.onclick = showTerminal;
  };
}
function showDesktop() {
  show('Desktop', `<p>Linux · Remote display</p><div class="wallpaper"><pre>~/app\n\n$ ls reports\ntests.html\nrelease.md\nbuild.log</pre></div>
    <p>On a connected machine you can control the desktop and switch to landscape for a wider view.</p>`);
}
const screens = [() => openInbox(), showFiles, showTerminal, showDesktop];
tabs.forEach((tab, i) => {
  tab.onclick = () => {
    select(tabs, tab);
    screens[i]();
    sample.parentElement.scrollTop = 0;
  };
});
