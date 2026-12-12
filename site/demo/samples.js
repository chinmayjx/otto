// Fixed local conversations. The same artifacts are accessible through the
// agent's reply, Otto's Artifacts grid and each machine's project folder.
export const samples = {
  site: {
    folder: 'site', title: 'Trail guide', versions: 2, time: '2m',
    prompt: 'Can you give the trail guide a warmer homepage? I want to try it on my phone.',
    reply: 'I moved the hike details under the landscape and added a route picker. Here’s the new homepage.',
    detail: 'I’m checking the layout on smaller screens now.',
  },
  api: {
    folder: 'api', title: 'Latency report', versions: 2, time: '5m',
    prompt: 'Why is the routes API so slow? Compare it with the cache turned on.',
    reply: 'The same elevation data was being fetched on every request. Caching it brought the median down from 480 ms to 124 ms.',
    detail: 'I’m running the load test again with more clients.',
  },
  app: {
    folder: 'app', title: 'Android test report', versions: 1, time: '13m',
    prompt: 'Run the Android tests and send me the report when they finish.',
    reply: 'All 24 tests passed, including the new offline route test. The debug build is ready.',
    detail: 'The report includes results for each test suite.',
  },
  docs: {
    folder: 'docs', title: 'Release notes', versions: 1, time: '2h', public: true,
    prompt: 'Write short release notes for the new offline maps and search shortcuts.',
    reply: 'I led with offline maps and included the keyboard shortcut for search.',
    detail: 'You can share this draft with the team.',
  },
  tests: {
    folder: 'api', title: 'Regression tests', versions: 2, time: '5h',
    prompt: 'Can you fix the intermittent failure in the trail sync tests?',
    reply: 'The test was reading the cache before the sync completed. It now waits for the write. All 24 checks passed.',
    detail: 'I ran the suite ten times to check the fix.',
  },
};

export const routes = [
  ['Pine Valley', '6.2 km', '2 hr 10', '310 m'],
  ['Summit Pass', '12 km', '4 hr 20', '830 m'],
  ['River Walk', '3.4 km', '55', '65 m'],
];

export function preview(id, version, route) {
  if (id === 'site') {
    const [title, length, time, gain] = routes[route];
    return `<article class="trail-page">
      <div class="landscape"><b>△ &nbsp;Trail guide</b><h3>${version === 1 ? 'Explore the valley' : 'Take the<br>scenic route.'}</h3></div>
      <div class="trip"><small>FEATURED HIKE</small><h3>${title}</h3>
        <div class="stats"><span>Distance<b>${length}</b></span><span>Duration<b>${time}m</b></span><span>Ascent<b>${gain}</b></span></div>
        ${version > 1 ? '<button data-action="route">Next hike &nbsp; →</button>' : ''}
      </div>
    </article>`;
  }
  if (id === 'api') return `<article class="report"><small>ROUTES API &nbsp; / &nbsp; p50</small>
    <h3>Latency report</h3><p>Median response time over 1,000 requests</p>
    <b>Before · 480 ms</b><meter value="480" max="500"></meter>
    <b>Cached · ${version === 1 ? 252 : 124} ms</b><meter value="${version === 1 ? 252 : 124}" max="500"></meter>
    <p>Cache hits skip the elevation lookup.</p></article>`;
  if (id === 'docs') return `<article class="report"><small>TRAIL GUIDE &nbsp; / &nbsp; v1.4</small><h3>Release notes</h3>
    <b>Maps that work offline</b><p>Save a hike before you leave home. The map and directions stay available without a signal.</p>
    <b>Faster search</b><p>Press / to find a trail by name. Use the arrow keys to move between matches.</p></article>`;
  const failed = id === 'tests' && version === 1;
  return `<article class="report"><small>TRAIL GUIDE &nbsp; / &nbsp; BUILD 42</small><h3>${samples[id].title}</h3>
    <strong>${failed ? '23 passed · 1 failed' : '24 passed · 0 failed'}</strong>
    <p>✓ &nbsp; Route search &nbsp; · &nbsp; 8/8</p><p>✓ &nbsp; Offline maps &nbsp; · &nbsp; 10/10</p>
    <p>${failed ? '✕' : '✓'} &nbsp; Trail sync &nbsp; · &nbsp; ${failed ? 5 : 6}/6</p></article>`;
}
