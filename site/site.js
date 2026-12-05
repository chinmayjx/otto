// The hero's chat app changes under the same handle: by itself until someone picks one.
const heroPhone = document.getElementById('hero-phone');
const tabs = [...document.querySelectorAll('.app-tabs button')];
let cycling = !matchMedia('(prefers-reduced-motion: reduce)').matches;

function showApp(name) {
  heroPhone.dataset.app = name;
  for (const tab of tabs) tab.setAttribute('aria-selected', String(tab.dataset.app === name));
}

for (const tab of tabs) {
  tab.addEventListener('click', () => {
    cycling = false;
    showApp(tab.dataset.app);
  });
}

setInterval(() => {
  if (!cycling || document.hidden) return;
  const next = (tabs.findIndex(tab => tab.dataset.app === heroPhone.dataset.app) + 1) % tabs.length;
  showApp(tabs[next].dataset.app);
}, 2800);

// The artifact opens over the chat once the mock-up is in view; the card, the handle and the close button toggle it.
const artifactPhone = document.getElementById('artifact-phone');
const toggle = open => artifactPhone.classList.toggle('open', open);
artifactPhone.querySelector('.art-card').addEventListener('click', () => toggle(true));
artifactPhone.querySelector('.art-card').addEventListener('keydown', event => {
  if (event.key === 'Enter' || event.key === ' ') toggle(true);
});
artifactPhone.querySelector('.sheet-close').addEventListener('click', () => toggle(false));
artifactPhone.querySelector('.handle').addEventListener('click', () => toggle());

new IntersectionObserver((entries, observer) => {
  if (!entries[0].isIntersecting) return;
  observer.disconnect();
  setTimeout(() => toggle(true), 900);
}, { threshold: 0.7 }).observe(artifactPhone);
