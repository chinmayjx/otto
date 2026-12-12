import { icon, mountain } from './icons.js?v=21';

// Local examples shared by the chat, artifact viewer and project folder.
export const samples = {
  site: {
    folder: 'site', title: 'Trail guide', versions: 2, time: '2m',
    prompt: 'Warm up the homepage and add the Pine Valley map.',
    reply: 'I added a sunrise and a route picker. Try it on your phone.',
    detail: 'The map download needs a CAPTCHA. Can you take over?',
  },
  api: {
    folder: 'api', title: 'Latency report', versions: 2, time: '5m',
    prompt: 'Can you speed up the route picker?',
    reply: 'I cached the elevation data. Median response time fell from 480\u00a0ms to 124\u00a0ms.',
    detail: 'Can I run a larger test on Cloud with 5,000 requests?',
  },
  app: {
    folder: 'app', title: 'Android test report', versions: 1, time: '13m',
    prompt: 'Run the Android tests before we ship the new maps.',
    reply: 'All 24 tests passed. I also checked that the map opens in airplane mode.',
    detail: 'The debug build is ready on Linux.',
  },
  docs: {
    folder: 'site', title: 'Release notes', versions: 1, time: '2h', public: true,
    prompt: 'Write release notes for the new offline maps and search shortcuts.',
    reply: 'I led with offline maps and added the keyboard shortcut for search.',
    detail: 'You can share this draft with the team.',
  },
  tests: {
    folder: 'api', title: 'Regression tests', versions: 2, time: '5h',
    prompt: 'Can you fix the intermittent failure in the trail sync tests?',
    reply: 'The test read the cache too early. It now waits for the write to finish.',
    detail: 'All ten reruns passed. Compare both versions in the report.',
  },
};

export const routes = [
  ['Pine Valley', '6.2 km', '2 hr 10', '310 m'],
  ['Summit Pass', '12 km', '4 hr 20', '830 m'],
  ['River Walk', '3.4 km', '55', '65 m'],
];

// Keep even the smallest preview recognizable without shrinking a page of text.
// Explicit arc wedges avoid stroke-dasharray seam glitches on curved paths.
const wedges = Array.from({length: 24}, (_, i) => {
  const a1 = (i * 15 - 88.2) * Math.PI / 180;
  const a2 = (i * 15 - 76.8) * Math.PI / 180;
  const pt = a => `${(44 + 38 * Math.cos(a)).toFixed(2)} ${(44 + 38 * Math.sin(a)).toFixed(2)}`;
  return `M${pt(a1)}A38 38 0 0 1 ${pt(a2)}`;
});
const fullDial = wedges.join('');
const passDial = wedges.slice(0, 23).join('');

function dial(failed) {
  return `<svg class="test-dial" viewBox="0 0 88 88" aria-hidden="true">
    <path d="${failed ? passDial : fullDial}" stroke-width="8" stroke-linecap="butt"/>
    ${failed ? `<path d="${wedges[23]}" stroke-width="8" stroke-linecap="butt" stroke="#cd5132"/>` : ''}
  </svg>`;
}

export function thumbnail(id) {
  let graphic = '';
  if (id === 'api') graphic = '<i></i><i></i>';
  if (id === 'app' || id === 'tests') graphic = dial(false) + icon('check');
  if (id === 'docs') graphic = mountain;
  return `<span class="thumb thumb-${id}" aria-hidden="true">${graphic}</span>`;
}

function latency(version) {
  const ms = version === 1 ? 252 : 124;
  return `<header>Routes API <span>1,000 requests</span></header>
    <h3>Latency report</h3>
    <p>Median response time</p>
    <div class="timing"><strong>${ms}<small> ms</small></strong>
      <b>${Math.round((1 - ms / 480) * 100)}% lower</b>
    </div>
    <div class="comparison">
      <div>Before <b>480 ms</b></div><i></i>
      <div>With cache <b>${ms} ms</b></div><i style="width:${ms / 480 * 100}%"></i>
    </div>
    <p>Each cache hit saves a trip to the elevation service.</p>`;
}

function tests(id, version) {
  const failed = id === 'tests' && version === 1;
  const passed = failed ? 23 : 24;
  return `<header>Trail guide <span>Build ${failed ? 41 : 42}</span></header>
    <h3>${samples[id].title}</h3>
    <div class="test-total">
      <strong>${dial(failed)}<span>${passed}</span></strong>
      <div><b>${passed} of 24 passed</b><p>${failed ? '1 failed' : 'No failures'} · 18.4 s</p></div>
    </div>
    ${['Route search', 'Offline maps', 'Trail sync'].map((name, i) => {
      const fail = i === 2 && failed;
      const count = [8, 10, 6][i];
      return `<div class="suite${fail ? ' failed' : ''}">${icon(fail ? 'close' : 'check')}${name}
        <b>${fail ? count - 1 : count} / ${count}</b></div>`;
    }).join('')}`;
}

function notes() {
  return `<header>Trail guide <span>v1.4</span></header><h3>Release notes</h3>
    <section>${icon('map')}<b>Offline maps</b><p>Save a hike before you leave. The route and directions work without a signal.</p></section>
    <section><svg aria-hidden="true"><use href="#search"/></svg><b>Faster search</b><p>Press / to find a trail by name. Use the arrow keys to browse the results.</p></section>`;
}

export function preview(id, version, route) {
  if (id === 'site') {
    const [title, length, time, gain] = routes[route];
    return `<article class="trail-page">
      <div class="landscape"><b>${mountain} Trail guide</b><h3>${version === 1 ? 'Explore the valley' : 'Take the<br>scenic route.'}</h3></div>
      <div class="trip"><small>FEATURED HIKE</small><h3>${title}</h3>
        <div class="stats"><span>Distance<b>${length}</b></span><span>Duration<b>${time}m</b></span><span>Ascent<b>${gain}</b></span></div>
        ${version > 1 ? '<button data-action="route">Next hike <svg aria-hidden="true"><use href="#arrow"/></svg></button>' : ''}
      </div>
    </article>`;
  }
  const body = id === 'api' ? latency(version) : id === 'docs' ? notes() : tests(id, version);
  return `<article class="report report-${id}">${body}</article>`;
}
