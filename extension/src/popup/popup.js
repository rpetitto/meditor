import { getSettings, saveSettings, getLibraryUrl, toPayload, shortHost, timeAgo } from '../shared/settings.js';

const $ = (id) => document.getElementById(id);

const state = {
  tabId: null,
  result: null,
  payload: toPayload(),
  settings: null,
  sentEntry: null,
};

// -----------------------------------------------------------------------------
// Boot
// -----------------------------------------------------------------------------

const tabUrl = (t) => t?.url || t?.pendingUrl || '';
const isWebTab = (t) => /^https?:/i.test(tabUrl(t));
const inSplitView = (t) => typeof t?.splitViewId === 'number' && t.splitViewId !== (chrome.tabs.SPLIT_VIEW_ID_NONE ?? -1);

async function getTargetTab() {
  // ?tabId= lets the popup be opened as a normal page (handy for debugging).
  const forced = Number(new URLSearchParams(location.search).get('tabId'));
  if (forced) return chrome.tabs.get(forced);

  const active = await chrome.tabs.query({ active: true, currentWindow: true });
  let tab = active.find(isWebTab) || active[0];
  if (isWebTab(tab)) return tab;

  // Split view: two tabs share the window and Chrome may report the other pane as active.
  if (inSplitView(tab)) {
    const partners = (await chrome.tabs.query({ windowId: tab.windowId }))
      .filter((t) => t.id !== tab.id && t.splitViewId === tab.splitViewId);
    const web = partners.find(isWebTab);
    if (web) return web;
  }

  // Some setups report the popup's window oddly; fall back to the last focused window.
  const focused = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  const focusedWeb = focused.find(isWebTab);
  if (focusedWeb) return focusedWeb;

  // Browsers that draw their own tabs (such as Crest) may report an internal page as active.
  // mEditor's page script records the page you last viewed or clicked; use that.
  return (await lastUsedTab(tab?.id)) || tab;
}

/** The web page the user last viewed or clicked (reported by mEditor's page script), if any. */
async function lastUsedTab(excludeId) {
  const { lastActive } = await chrome.runtime.sendMessage({ type: 'meditor:last-active' }).catch(() => ({}));
  if (!lastActive || lastActive.tabId === excludeId) return null;
  const recorded = await chrome.tabs.get(lastActive.tabId).catch(() => null);
  if (!recorded || (tabUrl(recorded) && !isWebTab(recorded))) return null;
  return { ...recorded, url: tabUrl(recorded) || lastActive.url };
}

const ALL_SITES = ['http://*/*', 'https://*/*'];

/** Offer the one-time access that lets mEditor find the article in browsers like Crest. */
async function offerAccess(reason = 'hidden') {
  const granted = await chrome.permissions.contains({ origins: ALL_SITES }).catch(() => false);
  const hint = $('unsupported-hint');
  const btn = $('allow-access');
  hint.hidden = false;
  // Crest only runs extensions on pages open in its Chromium engine, never in WebKit.
  const crestTip = 'In Crest, extensions only run on pages open in Chromium: if this page is in WebKit, choose Page → Open Page in Chromium.';
  if (granted) {
    hint.textContent = reason === 'blocked'
      ? `${crestTip} Otherwise, reload the page and open mEditor again.`
      : `${crestTip} Otherwise, click anywhere on the article (or reload it), then open mEditor again.`;
    btn.hidden = true;
    return;
  }
  hint.textContent = reason === 'blocked'
    ? `${crestTip} Some browsers also don’t give extensions access to the page you’re on; allow mEditor to read pages, then try again (this turns on automatic detection).`
    : `${crestTip} Some browsers also don’t tell extensions which tab you’re on; mEditor can find it if you allow it to read pages (this turns on automatic detection).`;
  btn.hidden = false;
  btn.onclick = async () => {
    // First await: the permission prompt needs this click's user gesture.
    let ok = false;
    try {
      ok = await chrome.permissions.request({ origins: ALL_SITES });
    } catch {
      ok = false;
    }
    if (!ok) return;
    await saveSettings({ autoDetect: true });
    btn.hidden = true;
    hint.textContent = 'Done. Click anywhere on the article (or reload it), then open mEditor again.';
    // The background worker now runs mEditor on open tabs; give it a moment, then retry.
    setTimeout(() => load({ rescan: true }), 1500);
  };
}

/** A short, readable form of the address the browser reports for a tab. */
function shownAddress(url) {
  const s = String(url || '');
  return s.length > 60 ? `${s.slice(0, 57)}…` : s;
}

async function requestExtraction(tabId) {
  const ask = () => chrome.tabs.sendMessage(tabId, { type: 'meditor:extract', withBody: true });
  try {
    const res = await ask();
    if (res) return res;
  } catch {
    // No content script yet (page opened before install, or it was blocked). Inject it.
  }
  await chrome.scripting.executeScript({ target: { tabId }, files: ['src/content/extract.js'] });
  return ask();
}

function show(view) {
  for (const id of ['view-loading', 'view-unsupported', 'view-result']) $(id).hidden = id !== view;
  $('footer').hidden = view !== 'view-result';
}

async function load({ rescan = false } = {}) {
  if (!rescan) show('view-loading');
  state.settings = await getSettings();
  state.libraryUrl = await getLibraryUrl();

  let tab;
  try {
    tab = await getTargetTab();
  } catch {
    tab = null;
  }
  if (!tab?.id) return unsupported('There is no active tab to read.');
  state.tabId = tab.id;

  const url = tabUrl(tab);
  if (url && !isWebTab(tab)) {
    const where = `Your browser reports this tab as “${shownAddress(url)}”.`;
    if (inSplitView(tab)) {
      return unsupported(`${where} In split view, click inside the article’s side first, then open mEditor again.`);
    }
    if (/^(chrome-extension|extension):/i.test(url)) {
      return unsupported(`${where} That’s a page shown by another extension (for example a reader view or tab suspender), which mEditor can’t read. Open the article itself and try again.`);
    }
    if (/^file:/i.test(url)) {
      return unsupported(`${where} mEditor only works on web pages (http / https).`);
    }
    // chrome://, edge://, about: and the like: the browser's own pages.
    return unsupported(`${where} Browsers don’t let extensions read their own pages. Open a news article and try again.`, { offer: true });
  }
  // Extension stores block every extension (Chrome Web Store, Microsoft Edge Add-ons).
  if (/^https:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com|microsoftedge\.microsoft\.com\/addons)/i.test(url)) {
    return unsupported('Browsers don’t let extensions run on extension stores. Open a news article and try again.');
  }

  let res;
  try {
    res = await requestExtraction(tab.id);
  } catch (err) {
    // Some browsers (Crest) point the popup at, or give access to, a different tab than the
    // one on screen. Try the page the user last viewed or clicked before giving up.
    const alt = await lastUsedTab(tab.id);
    if (alt) {
      try {
        res = await requestExtraction(alt.id);
        tab = alt;
        state.tabId = alt.id;
      } catch {
        res = null;
      }
    }
    if (!res) {
      return unsupported(inSplitView(tab)
        ? 'mEditor couldn’t read this tab. In split view, click inside the article’s side first, then open mEditor again.'
        : 'mEditor couldn’t read this page.', { offer: 'blocked' });
    }
  }
  if (!res?.ok) return unsupported(res?.error || 'Something went wrong reading this page.');

  state.result = res.result;
  state.result.page.favicon = tab.favIconUrl || res.result.page.favicon;
  state.payload = toPayload(res.result.data);

  const status = await chrome.runtime.sendMessage({ type: 'meditor:status', url: state.payload.url }).catch(() => null);
  state.sentEntry = status?.sent || null;

  renderAll();
  show('view-result');
}

function unsupported(reason, { offer = false } = {}) {
  $('unsupported-reason').textContent = reason;
  $('unsupported-hint').hidden = true;
  $('allow-access').hidden = true;
  show('view-unsupported');
  if (offer) offerAccess(offer === 'blocked' ? 'blocked' : 'hidden');
}

// -----------------------------------------------------------------------------
// Rendering
// -----------------------------------------------------------------------------

const VERDICT_COPY = {
  article: { news: 'News article detected', blog: 'Blog post detected', article: 'Article detected' },
  maybe: 'Might be an article',
  none: "Doesn't look like an article",
};

function renderAll() {
  renderVerdict();
  renderFields();
  renderPreview();
  renderJson();
  renderFooter();
}

function renderVerdict() {
  const { detection, page } = state.result;
  const el = $('verdict');
  el.dataset.verdict = detection.verdict;

  const copy = VERDICT_COPY[detection.verdict];
  $('verdict-title').textContent = typeof copy === 'string' ? copy : copy[detection.kind] || copy.article;

  const sub = [];
  if (detection.type) sub.push(detection.type.replace(/([a-z])([A-Z])/g, '$1 $2'));
  if (page.readingMinutes) sub.push(`${page.readingMinutes} min read`);
  sub.push(page.host);
  $('verdict-sub').textContent = sub.join(' · ');

  const pct = detection.confidence;
  $('ring-label').textContent = String(pct);
  requestAnimationFrame(() => {
    $('ring-value').style.strokeDashoffset = String(97.4 * (1 - pct / 100));
  });

  const list = $('signals');
  list.replaceChildren(...detection.signals.map(({ label, pts }) => {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = label;
    name.title = label;
    const badge = document.createElement('span');
    badge.className = `pts${pts < 0 ? ' neg' : ''}`;
    badge.textContent = `${pts > 0 ? '+' : ''}${pts}`;
    li.append(name, badge);
    return li;
  }));
  if (!detection.signals.length) {
    const li = document.createElement('li');
    li.textContent = 'No article signals found on this page.';
    list.append(li);
  }
}

function formatDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function renderPreview() {
  const { page } = state.result;
  const p = state.payload;

  const img = $('preview-img');
  if (p.image) {
    if (img.getAttribute('src') !== p.image) {
      img.hidden = true;
      img.onload = () => { img.hidden = false; $('preview-placeholder').hidden = true; };
      img.onerror = () => { img.hidden = true; $('preview-placeholder').hidden = false; };
      img.src = p.image;
    }
  } else {
    img.removeAttribute('src');
    img.hidden = true;
    $('preview-placeholder').hidden = false;
  }

  const fav = $('preview-favicon');
  if (page.favicon) {
    fav.onerror = () => { fav.hidden = true; };
    fav.onload = () => { fav.hidden = false; };
    if (fav.getAttribute('src') !== page.favicon) fav.src = page.favicon;
  }
  $('preview-site').textContent = page.siteName || shortHost(p.url || page.href);

  const title = $('preview-title');
  title.textContent = p.title || 'Untitled';
  title.classList.toggle('is-empty', !p.title);

  const dek = $('preview-dek');
  dek.textContent = p.description;
  dek.hidden = !p.description;

  const meta = $('preview-meta');
  meta.replaceChildren();
  const parts = [];
  if (p.dateline) {
    const place = document.createElement('span');
    place.className = 'preview__dateline';
    place.textContent = p.dateline;
    parts.push(place);
  }
  if (p.authors.length) {
    const by = document.createElement('span');
    by.append('By ');
    const shown = p.authors.slice(0, 3);
    shown.forEach((name, i) => {
      const b = document.createElement('b');
      b.textContent = name;
      by.append(b);
      if (i < shown.length - 2) by.append(', ');
      else if (i === shown.length - 2) by.append(p.authors.length > 3 ? ', ' : ' and ');
    });
    if (p.authors.length > 3) by.append(` +${p.authors.length - 3}`);
    parts.push(by);
  }
  const date = formatDate(p.published_date);
  if (date) parts.push(document.createTextNode(date));
  if (!parts.length) parts.push(document.createTextNode('No byline or date found'));
  parts.forEach((node, i) => {
    if (i) meta.append(' · ');
    meta.append(node);
  });
}

function isoToLocalInput(iso) {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function renderFields() {
  const p = state.payload;
  $('f-title').value = p.title;
  $('f-url').value = p.url;
  $('f-url-open').href = p.url || '#';
  $('f-image').value = p.image;
  $('f-date').value = isoToLocalInput(p.published_date);
  $('f-description').value = p.description;
  $('f-dateline').value = p.dateline;
  $('f-body').value = p.body_text;
  renderDateHint();
  renderBodyCount();
  renderThumb();
  renderChips();
}

function renderBodyCount() {
  const t = state.payload.body_text.trim();
  const words = t ? t.split(/\s+/).length : 0;
  $('f-body-count').textContent = words ? `${words.toLocaleString()} words` : 'none found';
}

function renderDateHint() {
  $('f-date-iso').textContent = state.payload.published_date || 'not found';
}

function renderThumb() {
  const img = $('f-image-thumb').querySelector('img');
  if (state.payload.image) {
    img.onload = () => { img.hidden = false; };
    img.onerror = () => { img.hidden = true; };
    if (img.getAttribute('src') !== state.payload.image) img.src = state.payload.image;
  } else {
    img.hidden = true;
    img.removeAttribute('src');
  }
}

function renderChips() {
  const box = $('f-authors');
  const input = $('f-author-input');
  box.querySelectorAll('.chip').forEach((c) => c.remove());
  state.payload.authors.forEach((name, i) => {
    const chip = document.createElement('span');
    chip.className = 'chip';
    const label = document.createElement('span');
    label.textContent = name;
    label.title = name;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.setAttribute('aria-label', `Remove ${name}`);
    remove.innerHTML = '<svg><use href="#i-x"/></svg>';
    remove.addEventListener('click', (e) => {
      e.stopPropagation();
      state.payload.authors.splice(i, 1);
      onPayloadChanged({ chips: true });
      input.focus();
    });
    chip.append(label, remove);
    box.insertBefore(chip, input);
  });
  input.placeholder = state.payload.authors.length ? 'Add another…' : 'Add author…';
}

const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function highlightJson(obj) {
  // Tokenize the raw JSON, escaping every piece; page-supplied text never reaches innerHTML unescaped.
  const json = JSON.stringify(obj, null, 2);
  const token = /("(?:\\.|[^"\\])*")(\s*:)?|([{}[\],])/g;
  let out = '';
  let last = 0;
  for (let m; (m = token.exec(json));) {
    out += escapeHtml(json.slice(last, m.index));
    if (m[1]) {
      const cls = m[2] ? 'k' : m[1] === '""' ? 'e' : 's';
      out += `<span class="${cls}">${escapeHtml(m[1])}</span>`;
      if (m[2]) out += `<span class="p">${escapeHtml(m[2])}</span>`;
    } else {
      out += `<span class="p">${m[3]}</span>`;
    }
    last = token.lastIndex;
  }
  return out + escapeHtml(json.slice(last));
}

function renderJson() {
  // Long article text would bury the other fields, so the view shows its start only;
  // Copy still copies everything.
  const shown = toPayload(state.payload);
  const extra = shown.body_text.length - 280;
  if (extra > 0) shown.body_text = `${shown.body_text.slice(0, 280)}… (+${extra.toLocaleString()} more characters)`;
  $('json-view').innerHTML = highlightJson(shown);
}

/** "Open in mEditor" link to the saved-stories screen, when the build has one. */
function libraryLink() {
  if (!state.libraryUrl) return null;
  const a = document.createElement('button');
  a.type = 'button';
  a.className = 'footer__link';
  a.id = 'open-library';
  a.textContent = 'Open in mEditor';
  a.addEventListener('click', () => chrome.tabs.create({ url: state.libraryUrl }));
  return a;
}

function renderFooter() {
  const btn = $('send');
  if (btn.dataset.state === 'sending') return;
  const note = $('footer-note');
  const verdict = state.result?.detection.verdict;

  btn.dataset.state = 'idle';
  btn.dataset.tone = verdict === 'article' || state.sentEntry ? '' : 'quiet';
  btn.querySelector('use').setAttribute('href', '#i-send');

  note.className = 'footer__note';
  note.title = '';
  note.replaceChildren();
  if (!state.settings.webhookUrl) {
    btn.dataset.tone = 'quiet';
    btn.querySelector('use').setAttribute('href', '#i-gear');
    $('send-label').textContent = 'Connect mEditor';
    note.textContent = 'mEditor isn’t connected yet.';
  } else if (state.sentEntry) {
    $('send-label').textContent = 'Send again';
    note.classList.add('ok');
    note.innerHTML = '<svg><use href="#i-check"/></svg>';
    note.append(`Already sent ${timeAgo(state.sentEntry.sentAt)}`);
    const link = libraryLink();
    if (link) note.append(' · ', link);
  } else {
    $('send-label').textContent = verdict === 'article' ? 'Send to mEditor' : 'Send anyway';
    note.textContent = 'Saves the article to mEditor';
  }
}

// -----------------------------------------------------------------------------
// Editing
// -----------------------------------------------------------------------------

function onPayloadChanged({ chips = false } = {}) {
  if (chips) renderChips();
  renderPreview();
  renderJson();
  if ($('send').dataset.state !== 'sending') {
    // An edit after a send/error resets the button so the new version can go out.
    if ($('send').dataset.state !== 'idle') renderFooter();
  }
}

function bindEditors() {
  $('f-title').addEventListener('input', (e) => {
    state.payload.title = e.target.value.replace(/\s*\n\s*/g, ' ');
    onPayloadChanged();
  });
  $('f-description').addEventListener('input', (e) => {
    state.payload.description = e.target.value.replace(/\s*\n\s*/g, ' ');
    onPayloadChanged();
  });
  $('f-dateline').addEventListener('input', (e) => {
    state.payload.dateline = e.target.value;
    onPayloadChanged();
  });
  $('f-url').addEventListener('input', (e) => {
    state.payload.url = e.target.value.trim();
    $('f-url-open').href = state.payload.url || '#';
    onPayloadChanged();
  });
  $('f-image').addEventListener('input', (e) => {
    state.payload.image = e.target.value.trim();
    renderThumb();
    onPayloadChanged();
  });
  $('f-date').addEventListener('input', (e) => {
    const d = e.target.value ? new Date(e.target.value) : null;
    state.payload.published_date = d && !Number.isNaN(d.getTime()) ? d.toISOString() : '';
    renderDateHint();
    onPayloadChanged();
  });

  $('f-body').addEventListener('input', (e) => {
    state.payload.body_text = e.target.value;
    renderBodyCount();
    onPayloadChanged();
  });

  const input = $('f-author-input');
  const commit = () => {
    const names = input.value.split(/[,;]/).map((s) => s.trim()).filter(Boolean);
    if (!names.length) return false;
    for (const n of names) {
      if (!state.payload.authors.some((a) => a.toLowerCase() === n.toLowerCase())) state.payload.authors.push(n);
    }
    input.value = '';
    onPayloadChanged({ chips: true });
    return true;
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ',' || e.key === 'Tab') {
      if (input.value.trim()) {
        e.preventDefault();
        commit();
      }
    } else if (e.key === 'Backspace' && !input.value && state.payload.authors.length) {
      state.payload.authors.pop();
      onPayloadChanged({ chips: true });
    }
  });
  input.addEventListener('blur', commit);
  input.addEventListener('paste', () => setTimeout(() => { if (/[,;]/.test(input.value)) commit(); }));
  $('f-authors').addEventListener('click', () => input.focus());
}

// -----------------------------------------------------------------------------
// Actions
// -----------------------------------------------------------------------------

async function send() {
  const btn = $('send');
  if (btn.dataset.state === 'sending') return;
  if (!state.settings.webhookUrl) {
    chrome.runtime.openOptionsPage();
    return;
  }
  // Pick up an author that was typed but not yet committed.
  if ($('f-author-input').value.trim()) $('f-author-input').dispatchEvent(new Event('blur'));

  const note = $('footer-note');
  btn.dataset.state = 'sending';
  btn.dataset.tone = '';
  btn.disabled = true;
  $('send-label').textContent = 'Sending…';

  let res;
  try {
    res = await chrome.runtime.sendMessage({ type: 'meditor:send', payload: state.payload, tabId: state.tabId });
  } catch (err) {
    res = { ok: false, error: String(err?.message || err) };
  }
  btn.disabled = false;

  note.className = 'footer__note';
  note.title = '';
  note.replaceChildren();
  if (res?.ok) {
    btn.dataset.state = 'sent';
    btn.querySelector('use').setAttribute('href', '#i-check');
    $('send-label').textContent = 'Saved to mEditor';
    note.classList.add('ok');
    note.textContent = res.textDropped ? 'Saved without the article text' : 'Saved just now';
    if (res.textDropped) note.title = 'The mEditor service needs an update to accept article text.';
    const link = libraryLink();
    if (link) note.append(' · ', link);
    state.sentEntry = { sentAt: res.sentAt || Date.now() };
  } else {
    btn.dataset.state = 'error';
    btn.querySelector('use').setAttribute('href', '#i-alert');
    $('send-label').textContent = 'Failed — try again';
    note.classList.add('bad');
    note.textContent = res?.error || 'mEditor couldn’t save this clip.';
    // Technical detail for whoever runs the mEditor service; the visible text stays plain.
    note.title = res?.detail || '';
    if (res?.needsSetup) {
      const fix = document.createElement('button');
      fix.type = 'button';
      fix.className = 'footer__fix';
      fix.textContent = 'Open Settings';
      fix.addEventListener('click', () => chrome.runtime.openOptionsPage());
      note.append(fix);
    }
  }
}

function selectTab(which) {
  const json = which === 'json';
  $('tab-fields').setAttribute('aria-selected', String(!json));
  $('tab-json').setAttribute('aria-selected', String(json));
  $('panel-fields').hidden = json;
  $('panel-json').hidden = !json;
  document.querySelector('.tabs').dataset.active = which;
}

async function copyJson() {
  const btn = $('copy-json');
  try {
    await navigator.clipboard.writeText(JSON.stringify(toPayload(state.payload), null, 2));
    btn.querySelector('span').textContent = 'Copied';
    btn.querySelector('use').setAttribute('href', '#i-check');
  } catch {
    btn.querySelector('span').textContent = 'Copy failed';
  }
  setTimeout(() => {
    btn.querySelector('span').textContent = 'Copy';
    btn.querySelector('use').setAttribute('href', '#i-copy');
  }, 1400);
}

function bindUi() {
  $('send').addEventListener('click', send);
  $('open-settings').addEventListener('click', () => chrome.runtime.openOptionsPage());
  $('refresh').addEventListener('click', async (e) => {
    const b = e.currentTarget;
    b.classList.remove('spin');
    void b.offsetWidth;
    b.classList.add('spin');
    await load({ rescan: true });
  });
  $('verdict-toggle').addEventListener('click', (e) => {
    const open = e.currentTarget.getAttribute('aria-expanded') !== 'true';
    e.currentTarget.setAttribute('aria-expanded', String(open));
    $('signals').hidden = !open;
  });
  $('tab-fields').addEventListener('click', () => selectTab('fields'));
  $('tab-json').addEventListener('click', () => selectTab('json'));
  $('copy-json').addEventListener('click', copyJson);
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      send();
    }
  });
  bindEditors();
}

bindUi();
load();
