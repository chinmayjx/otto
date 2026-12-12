// Run with `node tools/site-demo.mjs` after npm ci. Uses the repo's
// playwright-core and local Chrome, with no live server or paired device.
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { fileURLToPath } from 'node:url';

const origin = 'https://otto.test';
const browser = await chromium.launch(process.env.CHROME_PATH
  ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' });

async function check(width, mobile) {
  const page = await browser.newPage({
    viewport: {width, height: 850}, isMobile: mobile, hasTouch: mobile, reducedMotion: 'reduce',
  });
  const requests = [];
  const errors = [];
  page.setDefaultTimeout(4000);
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || !/^\/[\w./-]*$/.test(url.pathname)) {
      errors.push(url.href);
      return route.abort();
    }
    if (url.pathname.startsWith('/demo/')) {
      requests.push(url.pathname);
      if (url.pathname === '/demo/app.js') await wait(200);
    }
    const file = url.pathname === '/' ? '/index.html' : url.pathname;
    await route.fulfill({path: fileURLToPath(new URL(`../site${file}`, import.meta.url))});
  });
  const hit = selector => mobile ? page.tap(selector) : page.click(selector);
  const section = async selector => {
    await hit('#switch');
    await hit('.tiles ' + selector);
  };

  await page.goto(origin);
  await page.evaluate(() => document.fonts.ready);
  assert.deepEqual(requests, [], 'The simulator must stay off the initial request path');
  assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth));
  assert.equal(await page.innerText('.guide-views'), 'Switch the views');
  assert.equal(await page.innerText('.guide-handle'), 'Tap the handle');
  assert.equal(await page.locator('#switch').evaluate(el => getComputedStyle(el).webkitTapHighlightColor), 'rgba(0, 0, 0, 0)');
  // Tap over a real control while the module is still in flight.
  await page.locator('.phone').scrollIntoViewIfNeeded();
  const target = await page.locator(mobile ? '#handle' : '[data-chat=site]').boundingBox();
  const point = [target.x + target.width / 2, target.y + target.height / 2];
  if (mobile) await page.touchscreen.tap(...point);
  else await page.mouse.click(...point);
  assert.ok(await page.isHidden('.demo-help'));
  assert.ok(await page.isVisible('#inbox'));
  assert.ok(await page.locator('#switch').evaluate(el => el === document.activeElement));
  await hit('[data-chat=site]');
  await page.waitForSelector('.agent-head');
  assert.match(await page.innerText('.agent-head'), /Redesign homepage/);
  assert.doesNotMatch(await page.innerText('.agent'), /Tap the handle/);
  await hit('#handle');
  assert.ok(await page.isVisible('#inbox'));
  await hit('#handle');
  await hit('.artifact-link');
  await hit('[data-action=route]');
  await hit('#handle');
  assert.ok(await page.isVisible('.agent'));
  await hit('#handle');
  assert.match(await page.innerText('.section-page'), /Summit Pass/);
  await hit('#switch');
  assert.deepEqual(await page.locator('.sheet > .tiles button').allTextContents(),
    ['Chats', 'Artifacts', 'Browser', 'Schedules']);
  await hit('.tiles [data-section=Browser]');
  assert.match(await page.innerText('.address'), /trails\.example/);
  assert.equal(await page.locator('.tools button').count(), 0);
  await hit('.tab-count');
  await hit('.menu-dots');
  assert.ok(await page.isHidden('.sheet'));
  await section('[data-section=Artifacts]');
  assert.match(await page.innerText('.section-page'), /Summit Pass/);
  await hit('[data-action=home]');
  assert.ok(await page.isVisible('.art-grid'));
  const pinned = await page.locator('.section-page').evaluate(el => {
    const bar = el.querySelector('.lookup');
    const before = bar.getBoundingClientRect().top;
    el.scrollTop = el.scrollHeight;
    return el.scrollTop > 0 && Math.abs(before - bar.getBoundingClientRect().top) < 1;
  });
  assert.ok(pinned, 'Search and Public stay pinned as the artifacts scroll');
  await hit('[data-action=public]');
  assert.equal(await page.locator('.artifact:visible').count(), 1);
  await page.fill('[aria-label="Search artifacts"]', 'missing');
  assert.ok(await page.isVisible('.nothing'));
  await section('[data-section=Desktop][data-machine=Cloud]');
  assert.match(await page.innerText('.desk .captcha'), /not a robot/);
  assert.equal(await page.locator('.desk :is(button,input,a,[tabindex])').count(), 0);
  await section('[data-section=Terminal][data-machine=Cloud]');
  assert.match(await page.innerText('#switch'), /Cloud/);
  await hit('[data-action=build]');
  assert.match(await page.innerText('.shell'), /BUILD SUCCESSFUL/);
  await section('[data-section=Chats]');
  assert.ok(await page.isHidden('.demo-help'));
  await page.fill('#query', 'android');
  assert.equal(await page.locator('.row:visible').count(), 1);
  await hit('.row:visible');
  await hit('[data-action=follow]');
  await hit('[data-action=project]');
  assert.match(await page.innerText('.folder-path'), /~\/app/);
  assert.equal(requests.filter(path => path === '/demo/app.js').length, 1);
  assert.deepEqual(errors, []);
  await page.close();
}

try {
  await check(360, true);
  await check(1440, false);
  console.log('Otto demo passed on phone and desktop.');
} finally {
  await browser.close();
}
