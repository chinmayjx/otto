// The first frame is real HTML. Fetch the simulator only on intent, retaining
// a fast first tap even when its code or stylesheet is still in flight.
const phone = document.querySelector('.phone');
const events = new AbortController();
const help = phone.querySelector('.demo-help');
const workspace = phone.querySelector('.workspace');
const handle = phone.querySelector('#handle');
const caption = document.querySelector('#chats figcaption');
let loading;

// Dismiss immediately, even while the demo is loading. Never replay this tap.
workspace.inert = handle.inert = true;
help.hidden = false;
help.addEventListener('click', event => {
  event.stopPropagation();
  help.remove();
  workspace.inert = handle.inert = false;
  phone.querySelector('#switch').focus({preventScroll: true});
});
help.addEventListener('keydown', event => {
  if (event.key === 'Escape') help.click();
});

function load() {
  if (loading) return loading;
  const css = document.createElement('link');
  css.rel = 'stylesheet';
  css.href = new URL('./demo/app.css?v=18', import.meta.url);
  const styles = new Promise((resolve, reject) => {
    css.onload = resolve;
    css.onerror = reject;
    document.head.append(css);
  });
  loading = Promise.all([import('./demo/app.js?v=18'), styles])
    .then(([app]) => {
      app.init(phone);
      caption.textContent = 'Interactive demo';
      events.abort();
      return true;
    })
    .catch(() => {
      css.remove();
      loading = null;
      caption.textContent = 'Couldn’t load. Tap to retry.';
    });
  return loading;
}

for (const type of ['focusin', 'pointerenter', 'pointerdown']) {
  phone.addEventListener(type, load, {signal: events.signal});
}
phone.addEventListener('click', async event => {
  const button = event.target.closest('button');
  if (button && await load()) button.click();
}, {signal: events.signal});
