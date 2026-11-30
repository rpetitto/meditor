// End-to-end tests for mEditor.
//
//   node tests/run.mjs            # run everything
//   node tests/run.mjs --shots    # also write popup/options screenshots to docs/
//
// 1. Loads each fixture in a plain page, injects the content script and checks
//    the detection verdict and every extracted field.
// 2. Loads the real extension in Chromium, opens an article, checks the toolbar
//    badge, drives the popup, presses "Send" and checks the exact JSON that a
//    local stand-in webhook receives. The real Glide webhook is never called.

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import relayWorker, { validatePayload } from '../relay/src/worker.js';
import { startRelay } from '../relay/dev-server.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT = path.join(ROOT, 'extension');
const FIX = path.join(ROOT, 'tests', 'fixtures');
const SHOTS = process.argv.includes('--shots');

// ---------------------------------------------------------------------------
// Fixture server + fake webhook
// ---------------------------------------------------------------------------

const ROUTES = {
  '/2026/11/08/city-council-approves-riverfront-park-plan/': 'news-jsonld.html',
  '/science/researchers-map-deep-sea-vents': 'meta-only.html',
  '/local/bakery-celebrates-50-years': 'byline-dom.html',
  '/': 'homepage.html',
  '/products/trail-runner-3': 'product.html',
  '/local/town-library-reopens': 'article-clutter.html',
  '/2026/11/13/inside-the-race-to-rebuild-the-bridge': 'paywall.html',
};

// The story paragraphs of a fixture (plain <p> tags inside <article>, or the whole page).
const paragraphsOf = (file) => {
  const html = fs.readFileSync(path.join(FIX, file), 'utf8');
  const scope = html.includes('<article>') ? html.slice(html.indexOf('<article>'), html.indexOf('</article>')) : html;
  return [...scope.matchAll(/<p>([\s\S]*?)<\/p>/g)].map((m) => m[1].replace(/\s+/g, ' ').trim());
};
const NEWS_BODY = paragraphsOf('news-jsonld.html').join('\n\n');
const NEWS_DESCRIPTION = 'The 7-2 vote ends months of hearings and clears the way for construction next spring.';
const received = [];
const SECURE_TOKEN = 'test-token-7f3a9c';

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  // /hook accepts anything; /secure-hook answers like a real Glide trigger that has a bearer token;
  // /small-hook behaves like a relay from before article text (16 KB limit).
  if (url.pathname === '/hook' || url.pathname === '/secure-hook' || url.pathname === '/small-hook') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'content-type, accept, authorization');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (url.pathname === '/small-hook' && Buffer.byteLength(body) > 16 * 1024) {
        return res.writeHead(413, { 'Content-Type': 'application/json' }).end('{"error":"Payload too large."}');
      }
      if (url.pathname === '/secure-hook' && req.headers.authorization !== `Bearer ${SECURE_TOKEN}`) {
        return res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' }).end('Invalid bearer token');
      }
      received.push({ path: url.pathname, headers: req.headers, body });
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
    });
    return;
  }
  const file = ROUTES[url.pathname]
    || (url.pathname.startsWith('/media/') || url.pathname.startsWith('/img/') ? path.join('media', path.basename(url.pathname)) : null);
  const full = file && path.join(FIX, file);
  if (!full || !fs.existsSync(full)) return res.writeHead(404).end('not found');
  const type = full.endsWith('.html') ? 'text/html; charset=utf-8' : 'image/jpeg';
  res.writeHead(200, { 'Content-Type': type }).end(fs.readFileSync(full));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const ORIGIN = `http://127.0.0.1:${server.address().port}`;

// ---------------------------------------------------------------------------
// Tiny test harness
// ---------------------------------------------------------------------------

let failures = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failures += 1;
    console.log(`  ✗ ${name}\n      ${String(err.stack || err).split('\n').slice(0, 6).join('\n      ')}`);
  }
}

// ---------------------------------------------------------------------------
// 1. Extractor
// ---------------------------------------------------------------------------

const EXTRACT_JS = path.join(EXT, 'src', 'content', 'extract.js');

console.log('\nExtractor');
const browser = await chromium.launch();
const page = await browser.newPage();

async function extractFrom(urlPath) {
  await page.goto(ORIGIN + urlPath);
  await page.addScriptTag({ path: EXTRACT_JS });
  return page.evaluate(() => globalThis.__meditor.extract());
}

await test('JSON-LD @graph article: refs, entities, canonical, tracking params', async () => {
  const r = await extractFrom('/2026/11/08/city-council-approves-riverfront-park-plan/?utm_source=x&fbclid=abc');
  assert.equal(r.detection.verdict, 'article');
  assert.equal(r.detection.kind, 'news');
  assert.ok(r.detection.confidence >= 90, `confidence ${r.detection.confidence}`);
  assert.deepEqual(r.data, {
    url: `${ORIGIN}/2026/11/08/city-council-approves-riverfront-park-plan/?id=42`,
    title: 'City council approves riverfront park plan after “marathon” session',
    description: NEWS_DESCRIPTION,
    image: `${ORIGIN}/media/riverfront-park.jpg`,
    published_date: '2026-11-08T19:30:00.000Z',
    dateline: 'RIVERTON, Ore.',
    authors: ['María José Álvarez', 'John E. Smith'],
    body_text: NEWS_BODY,
  });
});

await test('Meta tags only: author meta with "By" and publisher suffix, relative og:image', async () => {
  const r = await extractFrom('/science/researchers-map-deep-sea-vents');
  assert.equal(r.detection.verdict, 'article', JSON.stringify(r.detection));
  assert.deepEqual(r.data, {
    url: `${ORIGIN}/science/researchers-map-deep-sea-vents`,
    title: 'Researchers map deep-sea vents',
    description: '',
    image: `${ORIGIN}/science/images/vents.jpg`,
    published_date: '2026-10-30T09:15:00.000Z',
    dateline: 'WOODS HOLE, Mass.',
    authors: ['Priya Raman'],
    body_text: paragraphsOf('meta-only.html').join('\n\n'),
  });
});

await test('No metadata at all: DOM byline, <time>, first large <img>, title suffix stripped', async () => {
  const r = await extractFrom('/local/bakery-celebrates-50-years');
  assert.notEqual(r.detection.verdict, 'none', JSON.stringify(r.detection));
  assert.deepEqual(r.data, {
    url: `${ORIGIN}/local/bakery-celebrates-50-years`,
    title: 'Local bakery celebrates 50 years',
    description: '',
    image: `${ORIGIN}/img/bakery.jpg`,
    published_date: '2026-09-14T08:00:00.000Z',
    dateline: '',
    authors: ["Sam O'Neill"],
    body_text: paragraphsOf('byline-dom.html').join('\n\n'),
  });
});

await test('article text keeps the story and drops page clutter', async () => {
  const r = await extractFrom('/local/town-library-reopens');
  assert.equal(r.data.body_text, [
    'The town library reopened on Saturday after an eighteen-month renovation that added a children\'s wing, a maker space and a reading room overlooking the river.',
    'A space for everyone',
    'Librarians said the redesign was shaped by two years of public meetings, where residents asked for longer hours, more quiet study space and better access for wheelchair users.',
    '• New hours: 8 a.m. to 9 p.m. on weekdays',
    '• Free laptop lending for card holders',
    'The project cost about four million dollars, most of it covered by a state grant and a voter-approved bond, and finished slightly under budget according to the town manager.',
  ].join('\n\n'));
});

await test('behind a paywall, the full text embedded by the publisher is used', async () => {
  const r = await extractFrom('/2026/11/13/inside-the-race-to-rebuild-the-bridge');
  assert.equal(r.data.body_text.split('\n\n').length, 4);
  assert.match(r.data.body_text, /^Crews worked through the night/);
  assert.match(r.data.body_text, /inspection report would be published next month\.$/);
  assert.doesNotMatch(r.data.body_text, /Subscribe/);
});

await test('article text is capped at 100,000 characters and skipped for badge-only checks', async () => {
  const paras = Array.from({ length: 1500 }, (_, i) => `<p>Paragraph ${i} of a very long article, padded with enough words to take up real space in the text.</p>`);
  await page.setContent(`<!doctype html><title>Long read</title><article><h1>Long read</h1>${paras.join('')}</article>`);
  await page.addScriptTag({ path: EXTRACT_JS });
  const full = await page.evaluate(() => globalThis.__meditor.extract());
  assert.ok(full.data.body_text.length <= 100002, String(full.data.body_text.length));
  assert.ok(full.data.body_text.endsWith(' …'));
  const light = await page.evaluate(() => globalThis.__meditor.extract({ withBody: false }));
  assert.equal(light.data.body_text, '');
});

await test('datelines are read in the common wire-service styles', async () => {
  await page.setContent('<!doctype html><title>t</title>');
  await page.addScriptTag({ path: EXTRACT_JS });
  const cases = [
    ['WASHINGTON (AP) — The Senate voted on Tuesday.', 'WASHINGTON'],
    ['SAN JUAN, Puerto Rico (AP) — Officials said power was restored.', 'SAN JUAN, Puerto Rico'],
    ["LONDON, Nov 8 (Reuters) - Britain's economy grew.", 'LONDON'],
    ['NEW YORK — Stocks rose on Monday as investors cheered earnings.', 'NEW YORK'],
    ['KYIV, Ukraine — Russian drones struck the capital overnight.', 'KYIV, Ukraine'],
    ['Paris (AFP) - France announced new measures on Wednesday.', 'Paris'],
    ['Washington CNN — President Donald Trump offered his assessment.', 'Washington'],
    ['The city council voted 7-2 late Tuesday — a surprise to many.', ''],
    ['NASA — the space agency — said the launch would slip a week.', ''],
    ['U.S. stocks fell sharply — the worst day since March.', ''],
  ];
  for (const [input, want] of cases) {
    assert.equal(await page.evaluate((s) => globalThis.__meditor.datelineFromText(s), input), want, input);
  }
});

await test('a marked-up dateline element and the description fallbacks are used', async () => {
  await page.setContent(`<!doctype html><title>t</title>
    <meta name="twitter:description" content="Twitter card summary.">
    <meta name="description" content="Plain meta description.">
    <article><h1>Storm hits coast</h1><div class="source"><span class="source__location">Miami</span> <span class="source__text">CNN</span></div>
    <p>A powerful storm battered the coast overnight, knocking out power to thousands of homes and businesses.</p></article>`);
  await page.addScriptTag({ path: EXTRACT_JS });
  const r = await page.evaluate(() => globalThis.__meditor.extract({ withBody: false }));
  assert.equal(r.data.dateline, 'Miami');
  assert.equal(r.data.description, 'Twitter card summary.');
});

await test('Homepage is not an article', async () => {
  const r = await extractFrom('/');
  assert.equal(r.detection.verdict, 'none', JSON.stringify(r.detection));
});

await test('Product page is not an article', async () => {
  const r = await extractFrom('/products/trail-runner-3');
  assert.equal(r.detection.verdict, 'none', JSON.stringify(r.detection));
});

await browser.close();

// ---------------------------------------------------------------------------
// 2. Relay (Cloudflare Worker code, called directly)
// ---------------------------------------------------------------------------

console.log('\nRelay');
const EXT_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const RELAY_ENV = { GLIDE_WEBHOOK_URL: 'https://glide.test/hook', GLIDE_TOKEN: 'relay-secret' };
const GOOD = { url: 'https://news.test/a', title: 'T', image: '', published_date: '2026-11-08T19:30:00.000Z', authors: ['A B'] };

async function callRelay({ method = 'POST', origin = EXT_ORIGIN, body = GOOD, env = RELAY_ENV, glide = () => new Response('ok') } = {}) {
  const forwarded = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => { forwarded.push({ url, init }); return glide(); };
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (origin) headers.Origin = origin;
    const res = await relayWorker.fetch(new Request('https://relay.test/', {
      method, headers, body: ['GET', 'OPTIONS'].includes(method) ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
    }), env);
    return { res, json: await res.clone().json().catch(() => null), forwarded };
  } finally {
    globalThis.fetch = realFetch;
  }
}

await test('forwards a valid clip to Glide with the bearer token, and only the five fields', async () => {
  const { res, json, forwarded } = await callRelay({ body: { ...GOOD, extra: 'dropped', authors: [' A B ', ''] } });
  assert.equal(res.status, 200);
  assert.deepEqual(json, { ok: true, status: 200 });
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].url, RELAY_ENV.GLIDE_WEBHOOK_URL);
  assert.equal(forwarded[0].init.headers.Authorization, 'Bearer relay-secret');
  assert.deepEqual(JSON.parse(forwarded[0].init.body), { ...GOOD, authors: ['A B'], description: '', dateline: '', body_text: '' });
  assert.equal(res.headers.get('access-control-allow-origin'), EXT_ORIGIN);
});

await test('forwards the article text, including long articles', async () => {
  const long = Array.from({ length: 600 }, (_, i) => `Paragraph ${i} of a long story with plenty of words in it.`).join('\n\n');
  const { res, forwarded } = await callRelay({ body: { ...GOOD, body_text: `  ${long}  ` } });
  assert.equal(res.status, 200);
  assert.ok(long.length > 30000);
  assert.equal(JSON.parse(forwarded[0].init.body).body_text, long);
});

await test('forwards the description and dateline', async () => {
  const { res, forwarded } = await callRelay({ body: { ...GOOD, description: ' A summary. ', dateline: 'LIMA, Peru' } });
  assert.equal(res.status, 200);
  const sent = JSON.parse(forwarded[0].init.body);
  assert.equal(sent.description, 'A summary.');
  assert.equal(sent.dateline, 'LIMA, Peru');
  assert.deepEqual(Object.keys(sent), ['url', 'title', 'description', 'image', 'published_date', 'dateline', 'authors', 'body_text']);
  const tooLong = await callRelay({ body: { ...GOOD, dateline: 'x'.repeat(121) } });
  assert.equal(tooLong.res.status, 400);
});

await test('rejects requests that are not from a Chrome extension', async () => {
  for (const origin of [null, 'https://evil.test', 'chrome-extension://short']) {
    const { res, forwarded } = await callRelay({ origin });
    assert.equal(res.status, 403, String(origin));
    assert.equal(forwarded.length, 0);
  }
  const pinned = await callRelay({ env: { ...RELAY_ENV, ALLOWED_ORIGINS: 'chrome-extension://pppppppppppppppppppppppppppppppp' } });
  assert.equal(pinned.res.status, 403);
});

await test('rejects malformed clips without calling Glide', async () => {
  const bad = [
    'not json', [], { ...GOOD, url: '' }, { ...GOOD, url: 'javascript:alert(1)' }, { ...GOOD, image: 'ftp://x' },
    { ...GOOD, title: 5 }, { ...GOOD, authors: 'A' }, { ...GOOD, authors: [1] }, { ...GOOD, published_date: 'soon' },
    { ...GOOD, title: 'x'.repeat(501) }, { ...GOOD, authors: Array(26).fill('A') },
  ];
  for (const body of bad) {
    const { res, json, forwarded } = await callRelay({ body });
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 60));
    assert.ok(json.error);
    assert.equal(forwarded.length, 0);
  }
  const huge = await callRelay({ body: { ...GOOD, body_text: 'x'.repeat(600 * 1024) } });
  assert.equal(huge.res.status, 413);
  const tooLong = await callRelay({ body: { ...GOOD, body_text: 'x'.repeat(100001) } });
  assert.equal(tooLong.res.status, 400);
  assert.match(tooLong.json.error, /body_text/);
});

await test('reports Glide token problems and outages without leaking the secret', async () => {
  const rejected = await callRelay({ glide: () => new Response('Invalid bearer token', { status: 401 }) });
  assert.equal(rejected.res.status, 502);
  assert.match(rejected.json.error, /rejected the relay’s bearer token/);
  const down = await callRelay({ glide: () => { throw new TypeError('fetch failed'); } });
  assert.equal(down.res.status, 502);
  const unconfigured = await callRelay({ env: {} });
  assert.equal(unconfigured.res.status, 500);
  const health = await callRelay({ method: 'GET' });
  assert.deepEqual(health.json, {
    ok: true, service: 'meditor-relay', version: '1.5',
    fields: ['url', 'title', 'description', 'image', 'published_date', 'dateline', 'authors', 'body_text'],
    configured: true,
  });
  for (const r of [rejected, down, unconfigured, health]) {
    const text = JSON.stringify(r.json);
    assert.ok(!text.includes('relay-secret') && !text.includes('glide.test'), text);
  }
});

await test('answers the CORS preflight for extensions only', async () => {
  const ok = await callRelay({ method: 'OPTIONS' });
  assert.equal(ok.res.status, 204);
  assert.match(ok.res.headers.get('access-control-allow-methods'), /POST/);
  const no = await callRelay({ method: 'OPTIONS', origin: 'https://evil.test' });
  assert.equal(no.res.status, 403);
  assert.equal(no.res.headers.get('access-control-allow-origin'), null);
});

assert.ok(validatePayload(GOOD).payload);

// ---------------------------------------------------------------------------
// 3. Extension end to end
// ---------------------------------------------------------------------------

console.log('\nExtension');
// For screenshots, serve the fixture site under a realistic host name instead of 127.0.0.1:port.
const SITE = SHOTS ? 'http://www.dailyledger.test' : ORIGIN;
// A placeholder relay URL for screenshots. The real webhook is never used by the tests.
const GLIDE = 'https://meditor-relay.your-subdomain.workers.dev/';
const LOCAL_HOOK = `${ORIGIN}/hook`;

const RAW = path.join(ROOT, 'store', 'raw');
if (SHOTS) fs.mkdirSync(RAW, { recursive: true });

// Chrome's permission prompt can't be clicked in automation, so the end-to-end run uses a
// copy of the extension with all-sites access already granted: the state after a user
// clicks the toolbar icon (activeTab) or approves automatic detection in Settings.
const EXT_RUN = fs.mkdtempSync(path.join(os.tmpdir(), 'meditor-ext-'));
fs.cpSync(EXT, EXT_RUN, { recursive: true });
const runManifest = JSON.parse(fs.readFileSync(path.join(EXT_RUN, 'manifest.json'), 'utf8'));
runManifest.host_permissions = ['http://*/*', 'https://*/*'];
fs.writeFileSync(path.join(EXT_RUN, 'manifest.json'), JSON.stringify(runManifest, null, 2));
// As package.sh would bake it from .library-url.
const LIBRARY_URL = `${ORIGIN}/library`;
fs.writeFileSync(path.join(EXT_RUN, 'config.json'), JSON.stringify({ webhookUrl: '', libraryUrl: LIBRARY_URL }));

await test('the shipped manifest asks for no site access up front', async () => {
  const mf = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
  assert.equal(mf.content_scripts, undefined);
  assert.equal(mf.host_permissions, undefined);
  assert.deepEqual(mf.permissions.sort(), ['activeTab', 'scripting', 'storage']);
  assert.deepEqual(mf.optional_host_permissions.sort(), ['http://*/*', 'https://*/*']);
});

const ctx = await chromium.launchPersistentContext('', {
  channel: 'chromium',
  headless: true,
  deviceScaleFactor: SHOTS ? 2 : 1,
  args: [
    `--disable-extensions-except=${EXT_RUN}`,
    `--load-extension=${EXT_RUN}`,
    `--host-resolver-rules=MAP www.dailyledger.test:80 127.0.0.1:${server.address().port}`,
  ],
});

let worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
const extId = new URL(worker.url()).host;

await test('service worker boots and seeds default settings', async () => {
  const settings = await worker.evaluate(async () => {
    for (let i = 0; i < 20; i += 1) {
      const s = await chrome.storage.sync.get(null);
      if ('autoSend' in s) return s;
      await new Promise((r) => setTimeout(r, 100));
    }
    return chrome.storage.sync.get(null);
  });
  // The source ships without a default webhook (package.sh bakes in the relay URL), and the
  // URL is never seeded into storage, so a newer build's default always takes effect.
  assert.equal('webhookUrl' in settings, false);
  assert.equal(settings.autoDetect, false);
  assert.equal(settings.autoSend, false);
  assert.equal(settings.autoSendThreshold, 70);
});

await test('first install without a webhook opens Settings', async () => {
  const isOptions = (p) => p.url().includes('/src/options/options.html');
  const opts = ctx.pages().find(isOptions) || await ctx.waitForEvent('page', { predicate: isOptions, timeout: 5000 });
  await opts.waitForSelector('#webhook-status.bad');
  assert.match(await opts.textContent('#webhook-status'), /Add your mEditor address/);
  assert.equal(await opts.isHidden('#reset'), true);
  await opts.close();
});

const storedWebhook = () => worker.evaluate(async () => (await chrome.storage.sync.get('webhookUrl')).webhookUrl);

// Without the "tabs" permission tab URLs/titles are hidden, so identify tabs by creation order.
const newestTabId = () => worker.evaluate(async () => Math.max(...(await chrome.tabs.query({})).map((t) => t.id)));

const article = await ctx.newPage();
await article.goto(`${SITE}/2026/11/08/city-council-approves-riverfront-park-plan/?utm_source=x`);
const tabId = await newestTabId();

const badge = async () => worker.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId);
const waitFor = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
};

const registeredScripts = () => worker.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts()).length);

await test('with automatic detection off, nothing runs on pages until mEditor is opened', async () => {
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(await badge(), '');
  assert.equal(await registeredScripts(), 0);
});

const popup = await ctx.newPage();
await popup.setViewportSize({ width: 384, height: 600 });
await popup.goto(`chrome-extension://${extId}/src/popup/popup.html?tabId=${tabId}`);

await test('opening mEditor reads the page on demand and badges it', async () => {
  await popup.waitForSelector('#view-result:not([hidden])');
  assert.equal(await popup.textContent('#verdict-title'), 'News article detected');
  assert.equal(await waitFor(async () => (await badge()) === '✓' && '✓'), '✓');
});

// Simulate what Chrome reports about tabs (split view, internal pages) by replacing
// chrome.tabs.query in the popup before it loads. Real tab ids are kept so extraction works.
async function popupWithFakeTabs(fake) {
  const p = await ctx.newPage();
  await p.setViewportSize({ width: 384, height: 600 });
  await p.addInitScript((tabs) => {
    const real = chrome.tabs.query.bind(chrome.tabs);
    chrome.tabs.query = async (q) => {
      if (q.active) return tabs.active;
      if (q.windowId !== undefined) return tabs.window;
      return real(q);
    };
  }, fake);
  await p.goto(`chrome-extension://${extId}/src/popup/popup.html`);
  return p;
}

await test('split view: when Chrome reports the other pane as active, the article pane is used', async () => {
  const p = await popupWithFakeTabs({
    active: [{ id: 999001, windowId: 1, active: true, url: 'chrome://newtab/', splitViewId: 7 }],
    window: [
      { id: 999001, windowId: 1, url: 'chrome://newtab/', splitViewId: 7 },
      { id: tabId, windowId: 1, url: `${SITE}/2026/11/08/city-council-approves-riverfront-park-plan/`, splitViewId: 7 },
    ],
  });
  await p.waitForSelector('#view-result:not([hidden])');
  assert.equal(await p.textContent('#verdict-title'), 'News article detected');
  await p.close();
});

const clearLastActive = () => worker.evaluate(() => chrome.storage.session.remove('lastActive'));

await test('pages report themselves when you use them', async () => {
  await clearLastActive();
  await article.bringToFront();
  await article.click('h1');
  const recorded = await waitFor(() => worker.evaluate(async () => (await chrome.storage.session.get('lastActive')).lastActive));
  assert.equal(recorded?.tabId, tabId);
  assert.match(recorded.url, /riverfront-park-plan/);
});

await test('when the browser reports an internal page (as Crest does), the page you last used is read', async () => {
  await worker.evaluate((t) => chrome.storage.session.set({ lastActive: { tabId: t.id, windowId: 1, url: t.url, at: Date.now() } }),
    { id: tabId, url: `${SITE}/2026/11/08/city-council-approves-riverfront-park-plan/` });
  const p = await popupWithFakeTabs({ active: [{ id: 999010, windowId: 1, active: true, url: 'chrome://newtab/' }], window: [] });
  await p.waitForSelector('#view-result:not([hidden])');
  assert.equal(await p.textContent('#verdict-title'), 'News article detected');
  await p.close();
});

await test('when the browser points mEditor at a tab it can\'t read, the page you last used is read', async () => {
  await worker.evaluate((t) => chrome.storage.session.set({ lastActive: { tabId: t.id, windowId: 1, url: t.url, at: Date.now() } }),
    { id: tabId, url: `${SITE}/2026/11/08/city-council-approves-riverfront-park-plan/` });
  // A tab id with no readable page and no visible address, as Crest can report.
  const p = await popupWithFakeTabs({ active: [{ id: 999030, windowId: 1, active: true }], window: [] });
  await p.waitForSelector('#view-result:not([hidden])');
  assert.equal(await p.textContent('#verdict-title'), 'News article detected');
  await p.close();
  await clearLastActive();
});

await test('on a tab that isn\'t a web page, the popup says what Chrome reports', async () => {
  await clearLastActive();
  const p = await popupWithFakeTabs({ active: [{ id: 999002, windowId: 1, active: true, url: 'chrome://newtab/' }], window: [] });
  await p.waitForSelector('#view-unsupported:not([hidden])');
  assert.equal(await p.textContent('#unsupported-reason'), 'Your browser reports this tab as “chrome://newtab/”. Browsers don’t let extensions read their own pages. Open a news article and try again.');
  // Access is already granted in this run, so the hint is to click the article.
  await p.waitForSelector('#unsupported-hint:not([hidden])');
  assert.match(await p.textContent('#unsupported-hint'), /open in Chromium.*click anywhere on the article/);
  assert.equal(await p.isHidden('#allow-access'), true);
  await p.close();
  await clearLastActive();

  await clearLastActive();
  const split = await popupWithFakeTabs({
    active: [{ id: 999003, windowId: 1, active: true, url: 'chrome://newtab/', splitViewId: 8 }],
    window: [{ id: 999003, windowId: 1, url: 'chrome://newtab/', splitViewId: 8 }, { id: 999004, windowId: 1, url: 'chrome://settings/', splitViewId: 8 }],
  });
  await split.waitForSelector('#view-unsupported:not([hidden])');
  assert.match(await split.textContent('#unsupported-reason'), /In split view, click inside the article’s side first/);
  await split.close();

  await clearLastActive();
  // Edge's internal pages and its add-ons store are handled the same way.
  await clearLastActive();
  const edgePage = await popupWithFakeTabs({ active: [{ id: 999006, windowId: 1, active: true, url: 'edge://newtab/' }], window: [] });
  await edgePage.waitForSelector('#view-unsupported:not([hidden])');
  assert.match(await edgePage.textContent('#unsupported-reason'), /^Your browser reports this tab as “edge:\/\/newtab\/”\. Browsers don’t let extensions read their own pages/);
  await edgePage.close();
  await clearLastActive();
  const edgeStore = await popupWithFakeTabs({ active: [{ id: tabId, windowId: 1, active: true, url: 'https://microsoftedge.microsoft.com/addons/detail/abc' }], window: [] });
  await edgeStore.waitForSelector('#view-unsupported:not([hidden])');
  assert.equal(await edgeStore.textContent('#unsupported-reason'), 'Browsers don’t let extensions run on extension stores. Open a news article and try again.');
  await edgeStore.close();

  await clearLastActive();
  const reader = await popupWithFakeTabs({ active: [{ id: 999005, windowId: 1, active: true, url: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/reader.html?url=x' }], window: [] });
  await reader.waitForSelector('#view-unsupported:not([hidden])');
  assert.match(await reader.textContent('#unsupported-reason'), /shown by another extension/);
  await reader.close();
});

await test('without a webhook, the send button asks for one instead', async () => {
  await popup.waitForSelector('#view-result:not([hidden])');
  assert.equal(await popup.textContent('#send-label'), 'Connect mEditor');
  assert.match(await popup.textContent('#footer-note'), /isn’t connected/);
});

// Point the extension at the local stand-in webhook. For screenshots, show a placeholder
// Glide URL instead; nothing is sent while it is set, and the local hook is restored
// (and asserted) before the first Send.
await worker.evaluate((url) => chrome.storage.sync.set({ webhookUrl: url }), SHOTS ? GLIDE : LOCAL_HOOK);
await popup.reload();

await test('popup shows verdict, preview and editable fields', async () => {
  await popup.waitForSelector('#view-result:not([hidden])');
  assert.equal(await popup.textContent('#verdict-title'), 'News article detected');
  assert.equal(await popup.inputValue('#f-title'), 'City council approves riverfront park plan after “marathon” session');
  assert.equal(await popup.locator('#f-authors .chip').count(), 2);
  assert.equal(await popup.textContent('#send-label'), 'Send to mEditor');
  assert.equal(await popup.textContent('#footer-note'), 'Saves the article to mEditor');
});

if (SHOTS) {
  await popup.waitForFunction(() => document.getElementById('preview-img').complete);
  await popup.waitForTimeout(900);
  await popup.screenshot({ path: path.join(RAW, 'popup-main.png') });
  await popup.emulateMedia({ colorScheme: 'dark' });
  await popup.waitForTimeout(300);
  await popup.screenshot({ path: path.join(RAW, 'popup-dark.png') });
  await popup.emulateMedia({ colorScheme: 'light' });
}

await test('JSON tab shows exactly the webhook schema', async () => {
  await popup.click('#tab-json');
  const json = JSON.parse(await popup.textContent('#json-view'));
  assert.deepEqual(Object.keys(json), ['url', 'title', 'description', 'image', 'published_date', 'dateline', 'authors', 'body_text']);
  if (SHOTS) {
    await popup.evaluate(() => { document.getElementById('main').scrollTop = 1e4; });
    await popup.waitForTimeout(400);
    await popup.screenshot({ path: path.join(RAW, 'popup-json.png') });
  }
  await popup.click('#tab-fields');
  if (SHOTS) {
    await popup.evaluate(() => { document.getElementById('main').scrollTop = 1e4; });
    await popup.waitForTimeout(300);
    await popup.screenshot({ path: path.join(RAW, 'popup-fields.png') });
    await popup.evaluate(() => { document.getElementById('main').scrollTop = 0; });
  }
});

await worker.evaluate((url) => chrome.storage.sync.set({ webhookUrl: url }), LOCAL_HOOK);

await test('editing a field and pressing Send POSTs the edited JSON', async () => {
  await popup.fill('#f-author-input', 'Pat Lee');
  await popup.press('#f-author-input', 'Enter');
  assert.equal(await storedWebhook(), LOCAL_HOOK);
  await popup.click('#send');
  await popup.waitForSelector('#send[data-state="sent"]', { timeout: 8000 });
  assert.equal(await popup.textContent('#send-label'), 'Saved to mEditor');
  assert.equal(await popup.textContent('#open-library'), 'Open in mEditor');
  if (SHOTS) {
    await popup.evaluate(() => { document.getElementById('main').scrollTop = 0; });
    await popup.waitForTimeout(500);
    await popup.screenshot({ path: path.join(RAW, 'popup-sent.png') });
  }
  assert.equal(received.length, 1);
  assert.match(received[0].headers['content-type'], /application\/json/);
  assert.deepEqual(JSON.parse(received[0].body), {
    url: `${SITE}/2026/11/08/city-council-approves-riverfront-park-plan/?id=42`,
    title: 'City council approves riverfront park plan after “marathon” session',
    description: NEWS_DESCRIPTION,
    image: `${SITE}/media/riverfront-park.jpg`,
    published_date: '2026-11-08T19:30:00.000Z',
    dateline: 'RIVERTON, Ore.',
    authors: ['María José Álvarez', 'John E. Smith', 'Pat Lee'],
    body_text: NEWS_BODY,
  });
});

await test('"Open in mEditor" opens the saved stories', async () => {
  const opened = ctx.waitForEvent('page', { predicate: (p) => p.url() === LIBRARY_URL, timeout: 5000 });
  await popup.click('#open-library');
  const lib = await opened;
  assert.equal(lib.url(), LIBRARY_URL);
  await lib.close();
});

await test('the popup shows the description and dateline', async () => {
  assert.equal(await popup.textContent('#preview-dek'), NEWS_DESCRIPTION);
  assert.equal(await popup.textContent('#preview-meta .preview__dateline'), 'RIVERTON, Ore.');
  assert.equal(await popup.inputValue('#f-description'), NEWS_DESCRIPTION);
  assert.equal(await popup.inputValue('#f-dateline'), 'RIVERTON, Ore.');
});

await test('the popup shows the article text with a word count', async () => {
  const words = NEWS_BODY.split(/\s+/).length;
  assert.equal(await popup.inputValue('#f-body'), NEWS_BODY);
  assert.equal(await popup.textContent('#f-body-count'), `${words} words`);
});

await test('badge switches to "sent" and the popup remembers it', async () => {
  assert.equal(await waitFor(async () => (await badge()) === '↑' && '↑'), '↑');
  await popup.reload();
  await popup.waitForSelector('#view-result:not([hidden])');
  assert.equal(await popup.textContent('#send-label'), 'Send again');
  assert.match(await popup.textContent('#footer-note'), /Already sent/);
});

await test('a failing webhook shows an error instead of "sent"', async () => {
  await worker.evaluate((url) => chrome.storage.sync.set({ webhookUrl: url }), `${ORIGIN}/nope`);
  await popup.reload();
  await popup.waitForSelector('#view-result:not([hidden])');
  await popup.click('#send');
  await popup.waitForSelector('#send[data-state="error"]', { timeout: 8000 });
  assert.equal(await popup.textContent('#footer-note'), 'mEditor couldn’t save this clip right now. Try again in a moment.');
  assert.equal(await popup.getAttribute('#footer-note', 'title'), 'HTTP 404: not found');
  await worker.evaluate((url) => chrome.storage.sync.set({ webhookUrl: url }), `${ORIGIN}/hook`);
});

await test('posting straight to a token-protected Glide trigger shows Glide\'s 401 reason', async () => {
  await worker.evaluate((url) => chrome.storage.sync.set({ webhookUrl: url }), `${ORIGIN}/secure-hook`);
  await popup.reload();
  await popup.waitForSelector('#view-result:not([hidden])');
  await popup.click('#send');
  await popup.waitForSelector('#send[data-state="error"]', { timeout: 8000 });
  assert.equal(await popup.textContent('#footer-note'), 'mEditor couldn’t save this clip right now. Try again in a moment.');
  // The technical cause stays available on hover for whoever runs the service.
  assert.equal(await popup.getAttribute('#footer-note', 'title'), 'HTTP 401: Invalid bearer token');
});

const relay = await startRelay({ env: { GLIDE_WEBHOOK_URL: `${ORIGIN}/secure-hook`, GLIDE_TOKEN: SECURE_TOKEN } });
const RELAY_URL = `http://127.0.0.1:${relay.address().port}/`;

await test('through the relay, Glide receives the clip with the token the extension never sees', async () => {
  const before = received.length;
  await worker.evaluate((url) => chrome.storage.sync.set({ webhookUrl: url }), RELAY_URL);
  await popup.reload();
  await popup.waitForSelector('#view-result:not([hidden])');
  await popup.click('#send');
  await popup.waitForSelector('#send[data-state="sent"]', { timeout: 8000 });
  assert.equal(received.length, before + 1);
  assert.equal(received.at(-1).path, '/secure-hook');
  assert.equal(received.at(-1).headers.authorization, `Bearer ${SECURE_TOKEN}`);
  assert.deepEqual(JSON.parse(received.at(-1).body), {
    url: `${SITE}/2026/11/08/city-council-approves-riverfront-park-plan/?id=42`,
    title: 'City council approves riverfront park plan after \u201cmarathon\u201d session',
    description: NEWS_DESCRIPTION,
    image: `${SITE}/media/riverfront-park.jpg`,
    published_date: '2026-11-08T19:30:00.000Z',
    dateline: 'RIVERTON, Ore.',
    authors: ['Mar\u00eda Jos\u00e9 \u00c1lvarez', 'John E. Smith'],
    body_text: NEWS_BODY,
  });
  // Nothing the extension stores or shows contains the token.
  const everything = await worker.evaluate(async () => JSON.stringify([await chrome.storage.sync.get(null), await chrome.storage.local.get(null)]));
  assert.ok(!everything.includes(SECURE_TOKEN));
  assert.ok(!everything.includes(paragraphsOf('news-jsonld.html')[2]), 'article text was stored in history');
  const latest = await worker.evaluate(async () => (await chrome.storage.local.get('history')).history[0]);
  assert.equal(latest.bodyWords, NEWS_BODY.split(/\s+/).length);
  const opts = await ctx.newPage();
  await opts.goto(`chrome-extension://${extId}/src/options/options.html`);
  assert.equal(await opts.locator('#token').count(), 0);
  assert.ok(!(await opts.content()).includes(SECURE_TOKEN));
  await opts.close();
});

await test('a relay from before article text still saves the clip, without the text', async () => {
  const before = received.length;
  await worker.evaluate((url) => chrome.storage.sync.set({ webhookUrl: url }), `${ORIGIN}/small-hook`);
  await popup.reload();
  await popup.waitForSelector('#view-result:not([hidden])');
  await popup.fill('#f-body', 'A very long article. '.repeat(1200));
  await popup.click('#send');
  await popup.waitForSelector('#send[data-state="sent"]', { timeout: 8000 });
  assert.match(await popup.textContent('#footer-note'), /^Saved without the article text/);
  assert.equal(received.length, before + 1);
  assert.equal(received.at(-1).path, '/small-hook');
  assert.equal(JSON.parse(received.at(-1).body).body_text, '');
});

await test('a relay with a stale token explains how to fix it', async () => {
  const stale = await startRelay({ env: { GLIDE_WEBHOOK_URL: `${ORIGIN}/secure-hook`, GLIDE_TOKEN: 'old-token' } });
  await worker.evaluate((url) => chrome.storage.sync.set({ webhookUrl: url }), `http://127.0.0.1:${stale.address().port}/`);
  await popup.reload();
  await popup.waitForSelector('#view-result:not([hidden])');
  await popup.click('#send');
  await popup.waitForSelector('#send[data-state="error"]', { timeout: 8000 });
  assert.match(await popup.textContent('#footer-note'), /^mEditor couldn’t save this clip right now/);
  assert.match(await popup.getAttribute('#footer-note', 'title'), /HTTP 502: Glide rejected the relay’s bearer token\. Update GLIDE_TOKEN/);
  stale.close();
  await worker.evaluate((url) => chrome.storage.sync.set({ webhookUrl: url }), `${ORIGIN}/hook`);
});

await test('turning on automatic detection in Settings badges pages as you browse', async () => {
  const opts = await ctx.newPage();
  await opts.goto(`chrome-extension://${extId}/src/options/options.html`);
  await opts.waitForTimeout(300);
  assert.equal(await opts.isChecked('#detect'), false);
  assert.equal(await opts.isDisabled('#auto'), true);

  await opts.check('#detect');
  assert.equal(await waitFor(async () => (await registeredScripts()) === 1), true);
  assert.equal(await opts.isDisabled('#auto'), false);
  const p = await ctx.newPage();
  await p.goto(`${SITE}/science/researchers-map-deep-sea-vents`);
  const t = await newestTabId();
  const tBadge = () => worker.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), t);
  assert.equal(await waitFor(async () => (await tBadge()) === '✓' && '✓'), '✓');
  await p.close();

  // After another tab was opened, headless Chrome stops producing frames for this one, which
  // stalls Playwright's "stable" wait. force skips that wait but still clicks for real
  // (a trusted user gesture, as chrome.permissions.request requires).
  await opts.bringToFront();
  await opts.uncheck('#detect', { force: true });
  assert.equal(await waitFor(async () => (await registeredScripts()) === 0), true);
  assert.equal(await opts.isDisabled('#auto'), true);

  await opts.check('#detect', { force: true }); // back on for the tests below
  assert.equal(await waitFor(async () => (await registeredScripts()) === 1), true);
  await opts.close();
});

await test('non-article page gets no badge and a quiet "Send anyway" button', async () => {
  const home = await ctx.newPage();
  await home.goto(`${SITE}/`);
  const homeTab = await newestTabId();
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(await worker.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), homeTab), '');
  const p = await ctx.newPage();
  await p.setViewportSize({ width: 384, height: 600 });
  await p.goto(`chrome-extension://${extId}/src/popup/popup.html?tabId=${homeTab}`);
  await p.waitForSelector('#view-result:not([hidden])');
  assert.equal(await p.textContent('#verdict-title'), "Doesn't look like an article");
  assert.equal(await p.textContent('#send-label'), 'Send anyway');
  await p.close();
  await home.close();
});

await test('auto-send posts once per article when enabled', async () => {
  await worker.evaluate(() => chrome.storage.sync.set({ autoDetect: true, autoSend: true, autoSendThreshold: 55 }));
  const before = received.length;
  const p = await ctx.newPage();
  await p.goto(`${SITE}/science/researchers-map-deep-sea-vents`);
  await waitFor(() => received.length > before, 6000);
  await p.reload();
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(received.length, before + 1);
  assert.equal(JSON.parse(received.at(-1).body).title, 'Researchers map deep-sea vents');
  // Detection reports skip the text; auto-send fetches it from the page before sending.
  assert.match(JSON.parse(received.at(-1).body).body_text, /^WOODS HOLE, Mass\. \(AP\) — A team of oceanographers/);
  assert.equal(JSON.parse(received.at(-1).body).dateline, 'WOODS HOLE, Mass.');
  await worker.evaluate(() => chrome.storage.sync.set({ autoSend: false, autoSendThreshold: 70 }));
  await p.close();
});

const TECH_WORDS = /glide|json|webhook|relay|workers\.dev|\bhttp\b|\bpost\b|payload|api\b/i;

await test('nothing users see mentions the tech stack', async () => {
  // Visible text only (innerText skips hidden panels such as the raw data view).
  await popup.reload();
  await popup.waitForSelector('#view-result:not([hidden])');
  const popupText = await popup.evaluate(() => document.body.innerText);
  assert.doesNotMatch(popupText, TECH_WORDS, popupText.match(TECH_WORDS)?.[0]);
  const opts = await ctx.newPage();
  await opts.goto(`chrome-extension://${extId}/src/options/options.html`);
  await opts.waitForSelector('.history li');
  const optsText = await opts.evaluate(() => document.body.innerText);
  assert.doesNotMatch(optsText, TECH_WORDS, optsText.match(TECH_WORDS)?.[0]);
  const mf = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
  assert.doesNotMatch(`${mf.name} ${mf.description} ${mf.action.default_title}`, TECH_WORDS);
  await opts.close();
});

await test('options page lists the history', async () => {
  const opts = await ctx.newPage();
  await opts.setViewportSize({ width: 900, height: 1100 });
  await opts.goto(`chrome-extension://${extId}/src/options/options.html`);
  await opts.waitForSelector('.history li');
  assert.ok(await opts.locator('.history li').count() >= 3);
  assert.equal(await opts.textContent('#conn-label'), 'Connected');
  assert.equal(await opts.evaluate(() => document.getElementById('advanced').open), false);
  if (SHOTS) {
    await worker.evaluate((url) => chrome.storage.sync.set({ webhookUrl: url, autoSend: false, autoSendThreshold: 70 }), GLIDE);
    await opts.reload();
    await opts.waitForSelector('.history li');
    await opts.waitForTimeout(500);
    await opts.screenshot({ path: path.join(ROOT, 'docs', 'options.png'), fullPage: true, scale: 'css' });
    await opts.setViewportSize({ width: 1280, height: 800 });
    await opts.waitForTimeout(300);
    await opts.screenshot({ path: path.join(RAW, 'options-1280.png'), scale: 'css' });
  }
  await opts.close();
});

await ctx.close();
relay.close();
fs.rmSync(EXT_RUN, { recursive: true, force: true });

// ---------------------------------------------------------------------------
// 4. Upgrade from v1.1 (Glide URL + token stored) to a relay build
// ---------------------------------------------------------------------------

console.log('\nUpgrade');
await test('updating replaces a stored Glide URL with the relay default and deletes any saved token', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meditor-upgrade-'));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'meditor-profile-'));
  fs.cpSync(EXT, dir, { recursive: true });
  const launch = () => chromium.launchPersistentContext(profile, {
    channel: 'chromium', headless: true, args: [`--disable-extensions-except=${dir}`, `--load-extension=${dir}`],
  });
  const swOf = async (c) => c.serviceWorkers()[0] || c.waitForEvent('serviceworker');
  try {
    // 1. A v1.1 user: the Glide URL in sync storage and a token in local storage.
    let browserCtx = await launch();
    let sw = await swOf(browserCtx);
    await sw.evaluate(async () => {
      await new Promise((r) => setTimeout(r, 300)); // let onInstalled seeding finish first
      await chrome.storage.sync.set({ webhookUrl: 'https://go.glideapps.com/api/container/plugin/webhook-trigger/APP/TRIGGER', autoSend: false });
      await chrome.storage.local.set({ webhookToken: 'old-token' });
    });
    await browserCtx.close();

    // 2. They unzip the relay build over the same folder (new default, new version) and restart.
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ webhookUrl: 'https://meditor-relay.example.workers.dev/' }));
    const mf = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    mf.version = '9.9.9';
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(mf, null, 2));

    browserCtx = await launch();
    sw = await swOf(browserCtx);
    const state = await waitFor(async () => {
      const s = await sw.evaluate(async () => ({ sync: await chrome.storage.sync.get(null), local: await chrome.storage.local.get(null) })).catch(() => null);
      return s && !('webhookToken' in s.local) && !('webhookUrl' in s.sync) ? s : null;
    }, 8000);
    assert.ok(state, 'storage was not migrated');
    assert.equal(state.sync.autoSend, false);
    const p = await browserCtx.newPage();
    await p.goto(`chrome-extension://${new URL(sw.url()).host}/src/options/options.html`);
    assert.equal(await p.inputValue('#webhook'), 'https://meditor-relay.example.workers.dev/');
    await browserCtx.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. The shipped build, with no site access granted
// ---------------------------------------------------------------------------

console.log('\nShipped build');
await test('when the browser hides the current tab, the popup offers to allow access', async () => {
  const shipped = await chromium.launchPersistentContext('', {
    channel: 'chromium', headless: true, args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  try {
    const sw = shipped.serviceWorkers()[0] || await shipped.waitForEvent('serviceworker');
    const id = new URL(sw.url()).host;
    const p = await shipped.newPage();
    await p.addInitScript(() => {
      chrome.tabs.query = async (q) => (q.active ? [{ id: 999020, windowId: 1, active: true, url: 'chrome://newtab/' }] : []);
    });
    await p.goto(`chrome-extension://${id}/src/popup/popup.html`);
    await p.waitForSelector('#allow-access:not([hidden])');
    assert.match(await p.textContent('#unsupported-hint'), /^In Crest, extensions only run on pages open in Chromium.*don’t tell extensions which tab/);
    assert.equal(await p.textContent('#allow-access'), 'Allow mEditor to find the article');
  } finally {
    await shipped.close();
  }
});

await test('when the browser gives no access to the page on screen, the popup offers to allow it', async () => {
  const shipped = await chromium.launchPersistentContext('', {
    channel: 'chromium', headless: true, args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  try {
    const sw = shipped.serviceWorkers()[0] || await shipped.waitForEvent('serviceworker');
    const id = new URL(sw.url()).host;
    const page = await shipped.newPage();
    await page.goto(`${ORIGIN}/2026/11/08/city-council-approves-riverfront-park-plan/`);
    const articleTab = await sw.evaluate(async () => Math.max(...(await chrome.tabs.query({})).map((t) => t.id)));
    // The real article tab, but no access granted for it (the click didn't grant activeTab).
    const p = await shipped.newPage();
    await p.addInitScript((tid) => {
      chrome.tabs.query = async (q) => (q.active ? [{ id: tid, windowId: 1, active: true }] : []);
    }, articleTab);
    await p.goto(`chrome-extension://${id}/src/popup/popup.html`);
    await p.waitForSelector('#allow-access:not([hidden])');
    assert.equal(await p.textContent('#unsupported-reason'), 'mEditor couldn’t read this page.');
    assert.match(await p.textContent('#unsupported-hint'), /^In Crest, extensions only run on pages open in Chromium.*don’t give extensions access to the page you’re on/);
  } finally {
    await shipped.close();
  }
});

server.close();

console.log(failures ? `\n${failures} test(s) failed\n` : '\nAll tests passed\n');
process.exit(failures ? 1 : 0);
