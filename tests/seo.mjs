import { chromium } from '@playwright/test';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { setup, parseHeaders } from './harness.mjs';
import { installClerkFixture } from './clerk-fixture.mjs';
const { mf, tokens } = await setup();
const site = 'https://yondetotte.oshi-katsu.com';
let browser;
try {
  const response = await mf.dispatchFetch(site + '/');
  assert.equal(response.status, 200);
  assert.ok(!response.headers.get('X-Robots-Tag')?.includes('noindex'));
  const html = await response.text();
  assert.match(html, /オリジナルかるた作成・オンライン対戦/);
  const robots = await mf.dispatchFetch(site + '/robots.txt');
  assert.match(robots.headers.get('Content-Type'), /text\/plain/);
  assert.match(await robots.text(), /Sitemap: https:\/\/yondetotte\.oshi-katsu\.com\/sitemap.xml/);
  const sitemap = await mf.dispatchFetch(site + '/sitemap.xml');
  assert.equal(sitemap.status, 200);
  assert.match(sitemap.headers.get('Content-Type'), /application\/xml/);
  const xml = await sitemap.text();
  assert.deepEqual(
    [...xml.matchAll(/<loc>(.*?)<\/loc>/g)].map((x) => x[1]),
    [site + '/', site + '/set/'],
  );
  for (const query of ['?room=' + 'a'.repeat(64), '?utm_source=test&room=' + 'a'.repeat(64)]) {
    const r = await mf.dispatchFetch(site + '/' + query);
    assert.match(r.headers.get('X-Robots-Tag'), /noindex/);
    // no-cache (not no-store) keeps the page eligible for the back/forward cache.
    assert.equal(r.headers.get('Cache-Control'), 'no-cache');
    assert.match(await r.text(), /name="robots" content="noindex, nofollow"/);
    const head = await mf.dispatchFetch(site + '/' + query, { method: 'HEAD' });
    assert.match(head.headers.get('X-Robots-Tag'), /noindex/);
  }
  const preview = await mf.dispatchFetch('https://preview.example.workers.dev/');
  assert.match(preview.headers.get('X-Robots-Tag'), /noindex/);
  assert.match(await preview.text(), /name="robots" content="noindex, nofollow"/);
  const previewRobots = await mf.dispatchFetch('https://preview.example.workers.dev/robots.txt');
  assert.match(await previewRobots.text(), /Disallow: \/\n/);
  const redirected = await mf.dispatchFetch(site + '/index.html?room=example', {
    redirect: 'manual',
  });
  assert.equal(redirected.status, 308);
  assert.equal(redirected.headers.get('Location'), site + '/?room=example');
  const api = await mf.dispatchFetch(site + '/api/config');
  // Public startup JSON must not block the bf-cache; personal API responses stay no-store.
  assert.equal(api.headers.get('Cache-Control'), 'no-cache');
  for (const path of ['/api/voicevox/voices', '/api/tts/config'])
    assert.equal((await mf.dispatchFetch(site + path)).headers.get('Cache-Control'), 'no-cache');
  assert.equal(
    (await mf.dispatchFetch(site + '/api/decks')).headers.get('Cache-Control'),
    'no-store',
  );
  const registeredPage = await mf.dispatchFetch(site + '/set/?registered=1');
  assert.equal(registeredPage.headers.get('Cache-Control'), 'no-cache');
  assert.match(api.headers.get('X-Robots-Tag'), /noindex/);
  const missing = await mf.dispatchFetch(site + '/does-not-exist');
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /ページが見つかりません/);
  const setPage = await mf.dispatchFetch(site + '/set/');
  assert.equal(setPage.status, 200);
  assert.ok(!setPage.headers.get('X-Robots-Tag')?.includes('noindex'));
  const setHtml = await setPage.text();
  assert.match(setHtml, /<title>[^<]*物理かるたセット[^<]*<\/title>/);
  assert.match(setHtml, /rel="canonical" href="https:\/\/yondetotte\.oshi-katsu\.com\/set\/"/);
  assert.match(setHtml, /name="robots" content="index, follow/);
  assert.ok(!/"@type": "(Product|Offer|AggregateRating)"/.test(setHtml));
  for (const res of [setPage, await mf.dispatchFetch(site + '/')]) {
    assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(res.headers.get('Referrer-Policy'), 'strict-origin-when-cross-origin');
    assert.equal(
      res.headers.get('Permissions-Policy'),
      'camera=(), geolocation=(), payment=(), usb=(), microphone=(self)',
    );
    const csp = res.headers.get('Content-Security-Policy');
    const directives = Object.fromEntries(
      csp.split(';').map((d) => {
        const [name, ...values] = d.trim().split(/\s+/);
        return [name, values];
      }),
    );
    assert.deepEqual(directives['default-src'], ["'self'"]);
    assert.deepEqual(directives['script-src'], [
      "'self'",
      'https://clerk.karta.test',
      'https://challenges.cloudflare.com',
    ]);
    assert.ok(!directives['script-src'].some((v) => v.includes('unsafe')));
    assert.ok(directives['style-src'].includes('https://fonts.googleapis.com'));
    assert.ok(directives['font-src'].includes('https://fonts.gstatic.com'));
    assert.ok(directives['connect-src'].includes('https://clerk.karta.test'));
    assert.ok(directives['connect-src'].includes('wss://yondetotte.oshi-katsu.com'));
    assert.ok(directives['img-src'].includes('https://img.clerk.com'));
    assert.deepEqual(directives['worker-src'], ["'self'", 'blob:']);
    for (const d of [
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "object-src 'none'",
      "form-action 'self'",
    ])
      assert.ok(csp.includes(d), d);
  }
  // Inline JavaScript would be blocked by script-src: only JSON-LD and external scripts remain.
  for (const file of ['public/index.html', 'public/set/index.html', 'public/404.html']) {
    const text = await readFile(file, 'utf8');
    assert.ok(!/\son[a-z]+=/i.test(text), file + ' has an inline event handler');
    for (const [tag] of text.matchAll(/<script\b[^>]*>/g))
      assert.ok(/type="application\/ld\+json"|\ssrc="/.test(tag), file + ': ' + tag);
  }
  // Non-HTML responses never get the document CSP; worker scripts get no CSP at all
  // (the TTS module worker runs WASM and takes the policy of its own response).
  const script = await mf.dispatchFetch(site + '/app.js');
  assert.equal(script.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.doesNotMatch(script.headers.get('Content-Security-Policy') ?? '', /script-src/);
  const ttsWorker = await mf.dispatchFetch(site + '/tts-worker.js');
  assert.equal(ttsWorker.headers.get('Content-Security-Policy'), null);
  // Static assets bypass the Worker in production; public/_headers covers them.
  const staticHeaders = parseHeaders(await readFile('public/_headers', 'utf8'));
  const rules = (path) => Object.fromEntries(staticHeaders(path));
  for (const path of ['/app.js', '/style.css', '/robots.txt', '/og-image.png', '/tts-worker.js']) {
    const h = rules(path);
    assert.equal(h['X-Content-Type-Options'], 'nosniff', path);
    assert.equal(h['Referrer-Policy'], 'strict-origin-when-cross-origin', path);
  }
  // The asset layer's 404.html (any unknown path) gets a strict CSP that forbids framing.
  const notFoundCsp = rules('/no/such/page')['Content-Security-Policy'];
  assert.match(notFoundCsp, /^default-src 'none';/);
  assert.match(notFoundCsp, /frame-ancestors 'none'/);
  assert.doesNotMatch(notFoundCsp, /script-src/);
  for (const path of ['/tts-worker.js', '/vendor/ort-wasm-simd-threaded.mjs'])
    assert.equal(rules(path)['Content-Security-Policy'], null, path);
  // Icons and social images (not fingerprinted) cache for a day; HTML/JS/CSS revalidate.
  for (const path of ['/og-image.png', '/og-set.png', '/favicon.svg', '/icon-512.png'])
    assert.equal(rules(path)['Cache-Control'], 'public, max-age=86400', path);
  for (const path of ['/app.js', '/style.css', '/set.css', '/404.html', '/font-swap.js'])
    assert.equal(rules(path)['Cache-Control'], undefined, path);
  assert.equal((await mf.dispatchFetch(site + '/_headers')).status, 404);
  const setPreview = await mf.dispatchFetch('https://preview.example.workers.dev/set/');
  assert.equal(setPreview.status, 200);
  assert.match(setPreview.headers.get('X-Robots-Tag'), /noindex/);
  assert.match(await setPreview.text(), /name="robots" content="noindex, nofollow"/);
  browser = await chromium.launch({
    executablePath:
      process.env.CHROMIUM_PATH ||
      (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : chromium.executablePath()),
    args: ['--no-sandbox'],
  });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const origin = (await mf.ready).origin;
  await page.route('**/*', (r) =>
    new URL(r.request().url()).origin === origin ? r.continue() : r.abort(),
  );
  await page.route('**/api/config', (r) =>
    r.fulfill({ contentType: 'application/json', body: JSON.stringify({ clerkKey: null }) }),
  );
  await page.goto(origin);
  const metadata = await page.evaluate((xml) => {
    const parsed = new DOMParser().parseFromString(xml, 'application/xml');
    return {
      title: document.title,
      description: document.querySelector('meta[name="description"]').content,
      canonical: document.querySelector('link[rel="canonical"]').href,
      robots: document.querySelector('meta[name="robots"]').content,
      og: document.querySelector('meta[property="og:image"]').content,
      card: document.querySelector('meta[name="twitter:card"]').content,
      structured: JSON.parse(
        document.querySelector('script[type="application/ld+json"]').textContent,
      ),
      headings: document.querySelectorAll('h1').length,
      xmlErrors: parsed.querySelectorAll('parsererror').length,
    };
  }, xml);
  assert.match(metadata.title, /オリジナルかるた/);
  assert.ok(metadata.description.length >= 60);
  assert.equal(metadata.canonical, site + '/');
  assert.equal(metadata.og, site + '/og-image.png');
  assert.equal(metadata.card, 'summary_large_image');
  assert.equal(metadata.headings, 1);
  assert.equal(metadata.xmlErrors, 0);
  assert.equal(metadata.structured['@context'], 'https://schema.org');
  assert.deepEqual(
    metadata.structured['@graph'].map((x) => x['@type']),
    ['WebSite', 'WebApplication'],
  );
  assert.equal(await page.locator('#faq details').count(), 8);
  await page.locator('#faq summary').first().click();
  assert.equal(await page.locator('#faq details').first().getAttribute('open'), '');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.goto(origin + '/set/');
  const setMeta = await page.evaluate(() => ({
    h1: document.querySelectorAll('h1').length,
    og: document.querySelector('meta[property="og:image"]').content,
    twitter: document.querySelector('meta[name="twitter:image"]').content,
    types: JSON.parse(document.querySelector('script[type="application/ld+json"]').textContent)[
      '@graph'
    ].map((x) => x['@type']),
    faq: document.querySelectorAll('#faq details').length,
    overflow: document.documentElement.scrollWidth > innerWidth,
  }));
  assert.equal(setMeta.og, site + '/og-set.png');
  assert.equal(setMeta.twitter, site + '/og-set.png');
  assert.equal(setMeta.h1, 1);
  assert.deepEqual(setMeta.types, ['WebSite', 'WebPage', 'BreadcrumbList']);
  assert.equal(setMeta.faq, 5);
  assert.ok(!setMeta.overflow);
  const nojs = await browser.newContext({ javaScriptEnabled: false });
  const staticPage = await nojs.newPage();
  await staticPage.route('**/*', (r) =>
    new URL(r.request().url()).origin === origin ? r.continue() : r.abort(),
  );
  await staticPage.goto(origin);
  assert.ok(await staticPage.locator('#about').innerText());
  assert.equal(await staticPage.locator('link[rel="canonical"]').getAttribute('href'), site + '/');
  // No-JS registration: plain form post, 303 to /set/?registered=1 with a server-rendered result.
  const nojsSet = await nojs.newPage();
  await nojsSet.route('**/*', (r) =>
    new URL(r.request().url()).origin === origin ? r.continue() : r.abort(),
  );
  await nojsSet.goto(origin + '/set/');
  await nojsSet.locator('#set-email').fill('nojs@example.com');
  await nojsSet.locator('input[name="consent"]').check();
  await Promise.all([
    nojsSet.waitForURL(/\/set\/\?registered=1#register$/),
    nojsSet.locator('.set-submit').click(),
  ]);
  assert.equal(await nojsSet.locator('#set-form').isVisible(), false);
  assert.match(await nojsSet.locator('#set-ok').innerText(), /登録しました/);
  assert.equal(
    await nojsSet.locator('meta[name="robots"]').getAttribute('content'),
    'noindex, nofollow',
  );
  // Errors: the /set/ page comes back (400) with the alert box at the top of the form,
  // focused and in view on a phone, and the submitted values still filled in.
  const phone = await browser.newContext({
    javaScriptEnabled: false,
    viewport: { width: 375, height: 700 },
  });
  const nojsErr = await phone.newPage();
  await nojsErr.route('**/*', (r) =>
    new URL(r.request().url()).origin === origin ? r.continue() : r.abort(),
  );
  await nojsErr.goto(origin + '/set/#register');
  await nojsErr.locator('#set-email').fill('nojs2@example.com');
  await nojsErr.locator('#set-message').fill('紙で遊びたい');
  await nojsErr.locator('#set-use').selectOption('event');
  const [errResponse] = await Promise.all([
    nojsErr.waitForResponse((r) => r.url().endsWith('/api/set-requests')),
    nojsErr
      .locator('#set-form')
      .evaluate((f) => (f.noValidate = true) && f.querySelector('.set-submit').click()),
  ]);
  assert.equal(errResponse.status(), 400);
  await nojsErr.locator('#set-error').filter({ hasText: '同意が必要' }).waitFor();
  assert.equal(
    await nojsErr.locator('#set-error').evaluate((e) => e === document.activeElement),
    true,
  );
  const box = await nojsErr.locator('#set-error').boundingBox();
  assert.ok(box.y >= 0 && box.y + box.height <= 700, 'alert box is in the viewport');
  assert.equal(await nojsErr.locator('#set-email').inputValue(), 'nojs2@example.com');
  assert.equal(await nojsErr.locator('#set-message').inputValue(), '紙で遊びたい');
  assert.equal(await nojsErr.locator('#set-use').inputValue(), 'event');
  assert.equal(
    await nojsErr.locator('meta[name="robots"]').getAttribute('content'),
    'noindex, nofollow',
  );
  // Fix the error and resend from the error page: lands on the success page.
  await nojsErr.locator('input[name="consent"]').check();
  await Promise.all([
    nojsErr.waitForURL(/\/set\/\?registered=1#register$/),
    nojsErr.locator('.set-submit').click(),
  ]);
  assert.match(await nojsErr.locator('#set-ok').innerText(), /登録しました/);
  await phone.close();
  // ?error= is no longer a page state: the plain page renders with an empty alert box.
  await nojsSet.goto(origin + '/set/?error=email');
  assert.equal(await nojsSet.locator('#set-error').innerText(), '');
  assert.equal(await nojsSet.locator('#set-email').getAttribute('aria-invalid'), null);
  // CSP: no violations on the main pages with the (mocked, cross-origin) Clerk SDK loaded.
  for (const path of ['/', '/#table-play', '/set/']) {
    const context = await browser.newContext();
    const p = await context.newPage();
    await p.addInitScript(() => {
      window.__cspViolations = [];
      document.addEventListener('securitypolicyviolation', (e) =>
        window.__cspViolations.push(e.violatedDirective + ' ' + e.blockedURI),
      );
    });
    const consoleCsp = [];
    p.on('console', (m) => /Content Security Policy/.test(m.text()) && consoleCsp.push(m.text()));
    await installClerkFixture(p, tokens.user_host);
    await p.route('https://fonts.googleapis.com/**', (r) =>
      r.fulfill({ contentType: 'text/css', body: 'body{}' }),
    );
    await p.goto(origin + path);
    if (path === '/') await p.locator('#login').waitFor({ state: 'visible' });
    else await p.waitForLoadState('networkidle');
    assert.equal(
      await p.evaluate(() =>
        [...document.querySelectorAll('link[data-font-swap]')].every((l) => l.rel === 'stylesheet'),
      ),
      true,
    );
    if (path === '/')
      // upload() in app.js reads canvas data URLs with fetch(); connect-src must allow it.
      assert.equal(await p.evaluate(() => fetch('data:text/plain,ok').then((r) => r.text())), 'ok');
    assert.deepEqual(await p.evaluate(() => window.__cspViolations), [], path);
    assert.deepEqual(consoleCsp, [], path);
    await context.close();
  }
  const png = await readFile('public/og-image.png');
  assert.equal(png.readUInt32BE(16), 1200);
  assert.equal(png.readUInt32BE(20), 630);
  const setPng = await readFile('public/og-set.png');
  assert.equal(setPng.readUInt32BE(16), 1200);
  assert.equal(setPng.readUInt32BE(20), 630);
  const icon = await readFile('public/apple-touch-icon.png');
  assert.equal(icon.readUInt32BE(16), 180);
  assert.equal(icon.readUInt32BE(20), 180);
  console.log(
    'PASS SEO: sitemap XML, robots, /set/ page, canonical, metadata, structured data, no-JS content and registration, CSP without violations, static _headers, mobile FAQ, OGP sizes, invite/preview noindex, preserved invite redirect, API exclusion and 404',
  );
} finally {
  await browser?.close();
  await mf.dispose();
}
