import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium, webkit } from 'playwright';

// Optional browser regression. Exercise the shipped scripts without a server or a real verification token.
for (const engine of [chromium, webkit]) test(engine.name() + ' 移动端单击验证', async t => {
  const browser = await engine.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    hasTouch: true, isMobile: true, viewport: { width: 375, height: 740 }, reducedMotion: 'reduce'
  });
  page.setDefaultTimeout(8000);
  const submissions = [];
  const requests = [];
  page.on('request', request => {
    if (request.method() === 'POST') requests.push(new URL(request.url()).pathname);
  });
  const id = 'abcdef0123456789', localId = '1111222233334444';
  await page.route('**/*', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/session') return route.fulfill({ json: {
      action: 'bind', player: 'Tester', captchaMode: 'click', days: 30, remaining: 180000
    } });
    if (path === '/api/intent') return route.fulfill({ json: { intent: 'a'.repeat(64) + '.' + 'b'.repeat(64) } });
    if (path === '/api/client-error') {
      assert.deepEqual(route.request().postDataJSON(), { ticket: 'a'.repeat(43), code: 'CLICK_REQUIRED' });
      return route.fulfill({ json: { rayId: localId } });
    }
    if (path === '/captcha/v1/pow') return route.fulfill({ json: {
      mode: 'click', minSolveMs: 0, expiresInMs: 60000, bits: 0, prefix: 'test'
    } });
    if (path === '/captcha/v1/verify') {
      submissions.push(route.request().postDataJSON());
      return route.fulfill({ status: 403, json: { error: '测试到此结束', rayId: id } });
    }
    const asset = path.match(/^\/captcha\/assets\/[0-9a-f]+\/(captcha\.(?:css|js)|pow-worker\.js)$/);
    const file = asset ? 'ncaptcha/dist/' + asset[1] : 'public/' + (path === '/' ? 'index.html' : path.slice(1));
    return route.fulfill({ path: fileURLToPath(new URL('../web/' + file, import.meta.url)) });
  });
  await page.goto('https://nauth.test/#' + 'a'.repeat(43));
  await page.locator('#password').fill('mobile-test-only');
  await page.locator('#confirm').fill('mobile-test-only');
  const submit = page.locator('#submit');
  assert.ok(await page.locator('#trace').isHidden());
  await submit.focus();
  assert.deepEqual(requests, ['/api/session']);
  await page.locator('#confirm').focus();
  // Playwright tap() has no hold duration. Keep the two events in separate WebKit timer ticks.
  await submit.evaluate(button => button.addEventListener('touchstart', () => {
    const start = performance.now();
    while (performance.now() === start) { /* wait one clock tick in this isolated fixture */ }
  }, { passive: true }));
  const feedback = page.locator('.captcha-host .feedback');
  const check = async (activate, expected) => {
    const before = submissions.length;
    await activate();
    await feedback.filter({ hasText: /测试到此结束|轻触|聚焦/ }).waitFor();
    await page.locator('#trace code').filter({ hasText: expected ? id : localId }).waitFor();
    if (!expected) {
      assert.match(await feedback.textContent(), /轻触/);
      assert.equal(submissions.length, before);
    } else {
      assert.equal(await feedback.textContent(), '测试到此结束');
      assert.equal(submissions.length, before + 1);
      const { click, hints } = submissions.at(-1);
      assert.equal(click.pointer, expected);
      assert.equal(hints.pointer, expected);
      assert.equal(click.webdriver, await page.evaluate(() => navigator.webdriver === true));
    }
  };
  await check(() => submit.tap(), 'touch');
  assert.deepEqual(requests, ['/api/session', '/api/intent', '/captcha/v1/pow', '/captcha/v1/verify']);
  await check(() => submit.evaluate(button => button.click()), null);
  await check(() => submit.press('Enter'), 'keyboard');
  await page.evaluate(() => {
    // Model a WebView that only delivers TouchEvents and the final compatibility click.
    for (const type of ['pointerdown', 'pointerup']) {
      document.addEventListener(type, e => e.stopImmediatePropagation(), true);
    }
  });
  await check(() => submit.tap(), 'touch');
  await page.evaluate(() => document.addEventListener('touchend', () => {
    document.dispatchEvent(new Event('touchcancel'));
  }, { capture: true, once: true }));
  await check(() => submit.tap(), null);
  await check(() => submit.tap(), 'touch');
  await page.locator('#confirm').fill('another-test-password');
  await submit.tap();
  await page.locator('#error').filter({ hasText: '不一致' }).waitFor();
  assert.ok(await page.locator('#trace').isHidden());
  await page.route('**/api/session', route => route.fulfill({ status: 410, json: { error: '链接已失效', rayId: id } }));
  await page.goto('https://nauth.test/?expired#' + 'b'.repeat(43));
  await page.locator('#result').filter({ hasText: '链接已失效' }).waitFor();
  assert.equal(await page.locator('#trace code').textContent(), id);
});
