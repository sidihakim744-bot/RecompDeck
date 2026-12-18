const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8');
const fn = (src, name) => src.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^}`, 'm'))[0];
// A `const name = ...;` out of app.js, up to the line that closes it.
function konst(name) {
  const start = app.indexOf(`const ${name} = `);
  assert.ok(start >= 0, name);
  const oneLine = app.indexOf('\n', start);
  const first = app.slice(start, oneLine);
  if (!first.trimEnd().endsWith('{')) return first;
  const end = app.indexOf('\n};', start);
  return app.slice(start, end + 3);
}

// Settings → Download sources → Discover Sources, drawn from the real file. The core's
// answers are fixtures on S here; nothing renders by asking for them.
function context(s, listAnswer, searchAnswer) {
  const calls = [];
  const c = vm.createContext({
    S: s || {},
    t: (x) => x,
    tf: (x, values) => x.replace(/\{(\w+)\}/g, (_, k) => values[k]),
    esc: (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])),
    URL,
    invoke: async (command, args) => { calls.push([command, args]); return command === 'registry_list' ? listAnswer : command === 'registry_search_all' ? searchAnswer : null; },
    setSection: () => {},
    document: { getElementById: () => null },
    window: {},
  });
  c.calls = calls;
  c.group = (title, body) => `<section><h3>${title}</h3>${body}</section>`;
  c.row = (b, sub, ctl) => `<div class="set-row"><b>${c.esc(b)}</b><span>${c.esc(sub)}</span>${ctl}</div>`;
  vm.runInContext(['registryUrlKey', 'sourceErrorText', 'registryBrowseEntries', 'registrySearchEntries', 'discoveryProvenance', 'discoveryState', 'discoveryStateLabel', 'SourceDiscoveryCard', 'RegistryCard', 'browseRegistryById', 'bucketBrowserRow', 'bucketBrowserRows', 'SourceDiscovery'].map((name) => fn(app, name)).join('\n'), c);
  // The search helpers are const arrows in app.js, so they come out by their own road.
  vm.runInContext([konst('fold'), konst('sfold'), konst('sMatch')].join('\n'), c);
  return c;
}

const on = { id: 'r1', name: 'Example Directory', kind: 'custom', url: 'https://example.com/api', enabled: true };
const off = { id: 'r2', name: 'Sleepy Directory', kind: 'custom', url: 'https://example.org/api', enabled: false };

test('with no library yet, the screen invites adding one, names none, and fetches nothing', () => {
  const c = context({ registries: [] });
  const html = c.SourceDiscovery();
  assert.match(html, /No library yet\./);
  // The well-known directory is only a grey hint: the field starts empty.
  assert.match(html, /id="registry-url" type="url" placeholder="https:\/\/library\.hydra\.wiki\/"/);
  assert.doesNotMatch(html, /id="registry-url"[^>]*value="/);
  assert.doesNotMatch(html, /registry-toggle|registry-open|registry-add-source/);
  assert.deepEqual(c.calls, []);
});

test('opening the section asks for the registry list once, then the cards show', async () => {
  const c = context({}, [on]);
  const first = c.SourceDiscovery();
  assert.match(first, /Reading your registries…/);
  await new Promise((res) => setImmediate(res));
  assert.equal(c.S.registries.length, 1);
  c.SourceDiscovery();
  assert.deepEqual(c.calls, [['registry_list', undefined]]);
});

test('an enabled library opens its browser by its name alone, and render fetches nothing', () => {
  const c = context({ registries: [on] });
  const html = c.SourceDiscovery();
  assert.match(html, /class="linklike" data-act="registry-open" data-id="r1">Example Directory</);
  assert.doesNotMatch(html, />Browse</);
  assert.match(html, /data-act="registry-toggle" data-id="r1">Disable<\/button>/);
  assert.doesNotMatch(html, /registry-browse|registry-add-source|Add selected/);
  assert.deepEqual(c.calls, []);
});

test('an off library offers Enable, reads Disabled, and its name is still the way in', () => {
  const c = context({ registries: [off] });
  const html = c.SourceDiscovery();
  assert.match(html, /data-act="registry-toggle" data-id="r2">Enable<\/button>/);
  assert.match(html, /source-status disabled">Disabled</);
  assert.match(html, /class="linklike" data-act="registry-open" data-id="r2">Sleepy Directory</);
});

test('opening an off library asks first: a yes turns it on and opens the browser', async () => {
  const s = { registries: [off] };
  const c = context(s);
  vm.runInContext(fn(app, 'act'), c);
  c.ask = async () => 'go';
  const opened = [];
  c.bucketBrowserModal = (r) => opened.push(r);
  c.invoke = async (command, args) => {
    if (command === 'registry_set_enabled') return [Object.assign({}, off, { enabled: true })];
    return null;
  };
  await c.act({ dataset: { act: 'registry-open', id: 'r2' } });
  assert.equal(s.registries[0].enabled, true);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].id, 'r2');
});

test('cancelling the ask turns nothing on and opens nothing', async () => {
  const s = { registries: [off] };
  const c = context(s);
  vm.runInContext(fn(app, 'act'), c);
  c.ask = async () => null;
  const opened = [];
  c.bucketBrowserModal = (r) => opened.push(r);
  await c.act({ dataset: { act: 'registry-open', id: 'r2' } });
  assert.equal(s.registries[0].enabled, false);
  assert.deepEqual(opened, []);
});

test('an enabled library opens its browser straight away', async () => {
  const s = { registries: [on] };
  const c = context(s);
  vm.runInContext(fn(app, 'act'), c);
  const opened = [];
  c.bucketBrowserModal = (r) => opened.push(r);
  await c.act({ dataset: { act: 'registry-open', id: 'r1' } });
  assert.deepEqual(opened, [on]);
  assert.deepEqual(c.calls, []);
});

const down = { id: 'r2', name: 'Down Directory', kind: 'custom', url: 'https://example.com/down-api', enabled: true };

test('Search all registries asks the core once and shows the merged answer', async () => {
  const c = context({ registries: [on], sources: [] }, undefined, {
    entries: [{ name: 'Alpha Sources', url: 'https://example.com/a.json', status: [], alreadyAdded: false, registries: ['Example Directory'], registry: 'Example Directory' }],
    registries: [{ id: 'r1', name: 'Example Directory', ok: true, error: null, count: 1 }],
  });
  vm.runInContext(fn(app, 'act'), c);
  await c.act({ dataset: { act: 'registry-search-all' } });
  assert.equal(c.calls.length, 1);
  assert.equal(c.calls[0][0], 'registry_search_all');
  assert.equal(c.calls[0][1].query, '');
  const html = c.SourceDiscovery();
  assert.match(html, /Alpha Sources/);
  assert.match(html, /From Example Directory/);
});

test('Search all registries with none turned on asks for nothing', async () => {
  const c = context({ registries: [off] });
  vm.runInContext(fn(app, 'act'), c);
  await c.act({ dataset: { act: 'registry-search-all' } });
  assert.deepEqual(c.calls, []);
  const html = c.SourceDiscovery();
  assert.match(html, /No registry is turned on\./);
});

test('the merged search shows provenance and statuses, and a registry that did not answer beside the rest', () => {
  const c = context({
    registries: [on, down],
    registrySearch: {
      entries: [
        { name: 'Shared Sources', url: 'https://example.com/a.json', gamesCount: 42, status: ['Trusted'], alreadyAdded: false, registries: ['Example Directory', 'Other Directory'], registry: 'Example Directory' },
        { name: 'Have Sources', url: 'https://example.com/b.json', status: [], alreadyAdded: true, registries: ['Example Directory'], registry: 'Example Directory' },
      ],
      registries: [
        { id: 'r1', name: 'Example Directory', ok: true, error: null, count: 2 },
        { id: 'r2', name: 'Down Directory', ok: false, error: 'The registry answered 403.', count: 0 },
      ],
    },
  });
  const html = c.SourceDiscovery();
  assert.match(html, /From Example Directory, Other Directory/);
  assert.match(html, /Down Directory registry did not answer\./);
  assert.doesNotMatch(html, /The registry answered 403\./);
  assert.match(html, />Trusted</);
  assert.match(html, /42 games/);
  assert.match(html, /data-act="registry-add-source" data-url="https:\/\/example\.com\/a\.json">Add<\/button>/);
  assert.match(html, /<button type="button" class="btn sm" disabled>Added<\/button>/);
  assert.deepEqual(c.calls, []);
});

test('a refused source keeps its own guided way in on its card: one fetch press and the refusal, nothing to paste', () => {
  const c = context({
    registries: [on],
    registrySearch: {
      entries: [
        { name: 'Blocked Sources', url: 'https://example.com/blocked.json', status: [], alreadyAdded: false, registries: ['Example Directory'], registry: 'Example Directory', addError: 'The source answered 403.' },
        { name: 'Plain Sources', url: 'https://example.com/plain.json', status: [], alreadyAdded: false, registries: ['Example Directory'], registry: 'Example Directory' },
      ],
      registries: [{ id: 'r1', name: 'Example Directory', ok: true, error: null, count: 2 }],
    },
  });
  const html = c.SourceDiscovery();
  assert.match(html, /data-sd-state="attention"/);
  assert.match(html, /The source answered 403\./);
  assert.match(html, /Solve the challenge in your browser\./);
  assert.match(html, /data-act="source-browser-fetch" data-url="https:\/\/example\.com\/blocked\.json">Fetch in browser<\/button>/);
  // The one assisted flow only: no paste box, no second way in, nothing to validate by hand.
  assert.doesNotMatch(html, /bb-paste|data-bb-paste|source-open-browser|source-retry|bb-validate|Paste the JSON the page shows/);
  // The plain source's card is a plain Add, with no guide of its own.
  assert.doesNotMatch(html, /data-act="source-browser-fetch" data-url="https:\/\/example\.com\/plain\.json"/);
});

test('the grid lists nothing before a search asks, and invites one once registries exist', () => {
  const c = context({ registries: [on] });
  const html = c.SourceDiscovery();
  assert.match(html, /Search your registries to find community sources\./);
  assert.doesNotMatch(html, /sd-grid/);
});

test('a registry filter keeps that registry slice of the answer, and the same chip lets it go', async () => {
  const s = {
    registries: [on, off],
    registrySearch: {
      entries: [
        { name: 'Alpha Sources', url: 'https://example.com/a.json', status: [], alreadyAdded: false, registries: ['Example Directory'], registry: 'Example Directory' },
        { name: 'Sleepy Sources', url: 'https://example.com/s.json', status: [], alreadyAdded: false, registries: ['Sleepy Directory'], registry: 'Sleepy Directory' },
      ],
      registries: [{ id: 'r1', name: 'Example Directory', ok: true, error: null, count: 1 }],
    },
  };
  const c = context(s);
  vm.runInContext(fn(app, 'act'), c);
  let html = c.SourceDiscovery();
  assert.match(html, /Alpha Sources/);
  assert.match(html, /Sleepy Sources/);
  await c.act({ dataset: { act: 'registry-filter', id: 'r2' } });
  assert.equal(s.registryFilter, 'r2');
  html = c.SourceDiscovery();
  assert.match(html, /Sleepy Sources/);
  assert.doesNotMatch(html, /Alpha Sources/);
  // The off registry's own slice says Disabled: its card is never a surprise Add.
  assert.match(html, /data-sd-state="disabled"/);
  await c.act({ dataset: { act: 'registry-filter', id: 'r2' } });
  assert.equal(s.registryFilter, '');
  html = c.SourceDiscovery();
  assert.match(html, /Alpha Sources/);
  assert.match(html, /Sleepy Sources/);
  assert.deepEqual(c.calls, []);
});

test('a card state comes from the core answers alone: added, refused, no link, else available', () => {
  const c = context({});
  const regs = [on, off];
  assert.equal(c.discoveryState({ url: 'https://e.com/a.json', alreadyAdded: true }, regs), 'added');
  assert.equal(c.discoveryState({ url: 'https://e.com/a.json', addError: 'no' }, regs), 'attention');
  assert.equal(c.discoveryState({ name: 'No Link' }, regs), 'unavailable');
  assert.equal(c.discoveryState({ url: 'https://e.com/a.json', registries: ['Sleepy Directory'] }, regs), 'disabled');
  assert.equal(c.discoveryState({ url: 'https://e.com/a.json', registries: ['Example Directory'] }, regs), 'available');
  assert.equal(c.discoveryState({ url: 'https://e.com/a.json', registries: ['Example Directory', 'Sleepy Directory'] }, regs), 'available');
  assert.equal(c.discoveryStateLabel('added'), 'Already Added');
  assert.equal(c.discoveryStateLabel('attention'), 'Requires Attention');
  assert.equal(c.discoveryStateLabel('disabled'), 'Disabled');
  assert.equal(c.discoveryStateLabel('unavailable'), 'Unavailable');
  assert.equal(c.discoveryStateLabel('available'), 'Available');
});

test('the disclaimer says the catalogue is not official, and the statuses stay the directory words', () => {
  const c = context({
    registries: [on],
    registrySearch: {
      entries: [{ name: 'Alpha Sources', url: 'https://example.com/a.json', status: ['Use At Your Own Risk'], alreadyAdded: false, registries: ['Example Directory'] }],
      registries: [{ id: 'r1', name: 'Example Directory', ok: true, error: null, count: 1 }],
    },
  });
  const html = c.SourceDiscovery();
  assert.match(html, /Community catalogue — Not official\. Check each source before installation\./);
  assert.match(html, /<span class="tag">Use At Your Own Risk<\/span>/);
});

test('the Add press marks the source Added in every list and redraws the browser', async () => {
  const s = {
    registries: [on],
    sources: [],
    registryBrowse: { r1: { items: [{ name: 'Alpha Sources', url: 'https://example.com/a.json', status: [], alreadyAdded: false }] } },
    registrySearch: {
      entries: [{ name: 'Alpha Sources', url: 'https://example.com/a.json', status: [], alreadyAdded: false, registries: ['Example Directory'], registry: 'Example Directory' }],
      registries: [{ id: 'r1', name: 'Example Directory', ok: true, error: null, count: 1 }],
    },
  };
  const c = context(s);
  vm.runInContext(fn(app, 'act'), c);
  let drew = 0;
  c.window.bucketBrowserDraw = () => { drew++; };
  c.addSourceByUrl = async () => { s.sources.push({ url: 'https://example.com/a.json' }); return null; };
  await c.act({ dataset: { act: 'registry-add-source', url: 'https://example.com/a.json' } });
  assert.equal(s.registryBrowse.r1.items[0].alreadyAdded, true);
  assert.equal(s.registrySearch.entries[0].alreadyAdded, true);
  assert.equal(drew, 1);
});

test('a refused Add keeps the source’s own error on its row', async () => {
  const s = {
    registries: [on],
    sources: [],
    registryBrowse: { r1: { items: [{ name: 'Bad Sources', url: 'https://example.com/bad.json', status: [], alreadyAdded: false }] } },
  };
  const c = context(s);
  vm.runInContext(fn(app, 'act'), c);
  c.addSourceByUrl = async () => 'The source answered 403.';
  await c.act({ dataset: { act: 'registry-add-source', url: 'https://example.com/bad.json' } });
  assert.equal(s.registryBrowse.r1.items[0].alreadyAdded, false);
  assert.equal(s.registryBrowse.r1.items[0].addError, 'The source answered 403.');
});

test('a browser row shows its facts and one Add; an added one reads Added and does nothing', () => {
  const c = context({});
  const row = c.bucketBrowserRow({ name: 'Alpha Sources', url: 'https://example.com/a.json', gamesCount: 42, description: 'A fictional list.', status: ['Trusted', 'Use At Your Own Risk'], alreadyAdded: false });
  assert.match(row, /<b>Alpha Sources<\/b>/);
  assert.match(row, /42 games · A fictional list\./);
  assert.match(row, /<span class="tag">Trusted<\/span>/);
  assert.match(row, /<span class="tag">Use At Your Own Risk<\/span>/);
  assert.match(row, /data-act="registry-add-source" data-url="https:\/\/example\.com\/a\.json"/);
  assert.match(row, /<span class="btn sm main bb-add">Add<\/span>/);
  const have = c.bucketBrowserRow({ name: 'Beta Sources', url: 'https://example.com/b.json', status: [], alreadyAdded: true });
  assert.match(have, /<span class="bb-have">✓ Added<\/span>/);
  assert.doesNotMatch(have, /registry-add-source/);
});

test("a refused source's browser row becomes its guided panel: the refusal and the one fetch press", () => {
  const c = context({});
  const row = c.bucketBrowserRow({ name: 'Blocked Sources', url: 'https://example.com/blocked.json', status: [], alreadyAdded: false, addError: 'The source answered 403.' });
  assert.match(row, /The source answered 403\./);
  assert.match(row, /Solve the challenge in your browser\./);
  assert.match(row, /data-act="source-browser-fetch" data-url="https:\/\/example\.com\/blocked\.json">Fetch in browser<\/button>/);
  // One button in the panel, and nothing left to paste or validate by hand.
  assert.equal((row.match(/<button /g) || []).length, 1);
  assert.doesNotMatch(row, /bb-paste|data-bb-paste|source-open-browser|source-retry|bb-validate|source-paste-json|Paste the JSON the page shows/);
  assert.doesNotMatch(row, /registry-add-source/);
});

test("the browser's search filters by name and description, the way search spells things", () => {
  const c = context({});
  const items = [
    { name: 'Alpha Sources', url: 'https://example.com/a.json', description: 'A fictional list.' },
    { name: 'Beta Sources', url: 'https://example.com/b.json', description: 'Pre-installed games.' },
  ];
  assert.deepEqual(c.bucketBrowserRows(items, 'alpha').map((e) => e.name), ['Alpha Sources']);
  assert.deepEqual(c.bucketBrowserRows(items, 'pre-installed').map((e) => e.name), ['Beta Sources']);
  assert.equal(c.bucketBrowserRows(items, '').length, 2);
  assert.equal(c.bucketBrowserRows(items, 'nothing at all').length, 0);
});

test('two spellings of one source link have one key', () => {
  const c = context({ registries: [] });
  assert.equal(c.registryUrlKey('https://Example.COM:443/a.json/'), c.registryUrlKey('https://example.com/a.json'));
  assert.notEqual(c.registryUrlKey('https://example.com/b.json'), c.registryUrlKey('https://example.com/a.json'));
  assert.equal(c.registryUrlKey('not a link'), 'not a link');
});

test('the fetch press opens the source in the launcher’s own window and says what happens next', async () => {
  const c = context(browsed());
  vm.runInContext(fn(app, 'act'), c);
  const toasts = [];
  c.toast = (m) => toasts.push(m);
  await c.act({ dataset: { act: 'source-browser-fetch', url: 'https://example.com/a.json' } });
  assert.equal(c.calls.length, 1);
  assert.equal(c.calls[0][0], 'source_browser_fetch');
  assert.equal(c.calls[0][1].url, 'https://example.com/a.json');
  assert.deepEqual(toasts, ['Solve the challenge in the window that opened — the source is added on its own.']);
});

test('a fetch press that cannot open the window says why on the panel’s own error line', async () => {
  const c = context(browsed());
  vm.runInContext(fn(app, 'act'), c);
  const toasts = [];
  c.toast = (m) => toasts.push(m);
  c.invoke = async () => { throw new Error("BLOCKED|The source's host only answers browsers."); };
  const errEl = { textContent: 'stale' };
  const panel = { querySelector: (sel) => (sel === '.bb-err' ? errEl : null) };
  await c.act({ dataset: { act: 'source-browser-fetch', url: 'https://example.com/a.json' }, closest: () => panel });
  assert.equal(errEl.textContent, "The source's host only answers browsers.");
  assert.deepEqual(toasts, []);
});

function browsed() {
  return {
    registries: [on],
    sources: [],
    registryBrowse: {
      r1: {
        items: [
          { name: 'Alpha Sources', url: 'https://example.com/a.json', status: [], alreadyAdded: false },
        ],
      },
    },
  };
}
