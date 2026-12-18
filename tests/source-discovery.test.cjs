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

// ---------- source kinds: the card chip, the classify menu, the ready-install skip ----------
// The source card and its menu, drawn from the real file like the discovery cards above. The
// constants menuRows leans on are stubbed; everything else is the real code.
function sourceCtx(s) {
  const calls = [];
  const c = vm.createContext({
    S: s || {},
    t: (x) => x,
    tf: (x, values) => x.replace(/\{(\w+)\}/g, (_, k) => values[k]),
    esc: (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])),
    invoke: async (command, args) => { calls.push([command, args]); return null; },
    setSection: () => {},
    MI: {}, M_CHEV: '', CHECK: '✓', MORE: '⋮',
    document: { getElementById: () => null },
    window: {},
  });
  c.calls = calls;
  vm.runInContext(konst('SOURCE_KINDS'), c);
  vm.runInContext(['sourceKindLabel', 'sourceKindItems', 'sourceDotColor', 'sourceAge', 'sourceSyncing', 'sourceErrorText', 'SourceStatusIndicator', 'SourceCard', 'sourceMenu', 'menuRows'].map((name) => fn(app, name)).join('\n'), c);
  return c;
}

const srcManual = { id: 's1', label: 'Kind Source', url: 'https://example.com/kind.json', enabled: true, games: 4, age: 120, kind: 'repack', kindSource: 'manual' };
const srcAuto = { id: 's2', label: 'Guessed Source', url: 'https://example.com/guess.json', enabled: true, games: 2, age: 120, kind: 'preinstalled', kindSource: 'auto' };
const srcPlain = { id: 's3', label: 'Plain Source', url: 'https://example.com/plain.json', enabled: true, games: 1, age: 120 };

test('a source card wears its kind as a chip beside its name, the core\'s guess or the player\'s word alike', () => {
  const c = sourceCtx({ sources: [srcManual, srcAuto] });
  const manual = c.SourceCard(srcManual);
  assert.match(manual, /<h4>Kind Source<\/h4><span class="tag kind">Repack<\/span>/);
  const guessed = c.SourceCard(srcAuto);
  assert.match(guessed, /<span class="tag kind">Pre-installed<\/span>/);
});

test('a source with no kind (or one the UI does not know) wears no chip', () => {
  const c = sourceCtx({ sources: [srcPlain] });
  assert.doesNotMatch(c.SourceCard(srcPlain), /tag kind/);
  assert.doesNotMatch(c.SourceCard(Object.assign({}, srcPlain, { kind: 'something-new' })), /tag kind/);
});

test('the classify group lists the eight kinds and Automatic, each a press on its own source', () => {
  const c = sourceCtx({});
  const items = c.sourceKindItems(srcManual);
  assert.equal(items.length, 9);
  // The items come out of the vm realm, so the comparison normalizes them (the downloads-page way).
  assert.deepEqual(JSON.parse(JSON.stringify(items.map((i) => i.kind))), ['repack', 'preinstalled', 'scene', 'drm-free', 'rom', 'mods', 'catalog', 'mixed', '']);
  for (const i of items) { assert.equal(i.act, 'source-kind'); assert.equal(i.url, srcManual.url); }
  assert.equal(items[0].label, 'Repack');
  assert.equal(items[7].label, 'Mixed');
  assert.equal(items[8].label, 'Automatic');
  // The tick marks the source's current word: its manual kind here, not Automatic.
  assert.equal(items[0].check, true);
  assert.equal(items[8].check, false);
});

test('a source the core classified itself ticks Automatic, and no kind', () => {
  const c = sourceCtx({});
  const items = c.sourceKindItems(srcAuto);
  assert.equal(items[1].check, false);
  assert.equal(items[8].check, true);
  const plain = c.sourceKindItems(srcPlain);
  assert.equal(plain[8].check, true);
});

test('the source menu offers the classify group with its nine children', () => {
  const c = sourceCtx({ sources: [srcManual] });
  c.menu = (el, items) => { c.menuItems = items; };
  c.sourceMenu({ dataset: { url: srcManual.url } });
  const classify = c.menuItems.find((i) => i !== '-' && i.label === 'Classify as…');
  assert.ok(classify, 'the menu has the classify row');
  assert.equal(classify.sub.length, 9);
  assert.equal(classify.sub[0].act, 'source-kind');
  assert.equal(classify.sub[8].kind, '');
});

test('menu rows carry each kind child its data-kind, Automatic its own empty one', () => {
  const c = sourceCtx({});
  const html = c.menuRows(c.sourceKindItems(srcManual));
  assert.match(html, /data-act="source-kind" data-id="" data-url="https:\/\/example\.com\/kind\.json" data-kind="repack"/);
  assert.match(html, /data-act="source-kind" data-id="" data-url="https:\/\/example\.com\/kind\.json" data-kind=""/);
  // A row without a kind carries no data-kind, so no other menu changes.
  assert.doesNotMatch(c.menuRows([{ label: 'Sync Games', act: 'source-refresh', url: 'https://example.com/kind.json' }]), /data-kind/);
});

test('picking a kind writes the source\'s word, redraws the section and reloads the catalog on behind it', async () => {
  const s = { sources: [srcManual], view: 'settings', setTab: 'sources' };
  const c = sourceCtx(s);
  const rows = [Object.assign({}, srcManual, { kind: 'scene', kindSource: 'manual' })];
  c.invoke = async (command, args) => { c.calls.push([command, args]); return command === 'source_meta_set' ? rows : null; };
  let twinResets = 0;
  c.srcTwinReset = () => { twinResets++; };
  const sections = [];
  c.setSection = (k, fade) => { sections.push([k, fade]); };
  // A catalog reload that never lands: act() must still finish, so the reload runs on behind it.
  c.loadCatalog = () => new Promise(() => {});
  vm.runInContext(fn(app, 'act'), c);
  await c.act({ dataset: { act: 'source-kind', url: srcManual.url, kind: 'scene' } });
  assert.deepEqual(JSON.parse(JSON.stringify(c.calls)), [['source_meta_set', { url: srcManual.url, patch: { kind: 'scene' } }]]);
  assert.equal(s.sources, rows);
  assert.equal(twinResets, 1);
  assert.deepEqual(sections, [['sources', false]]);
});

test('Automatic clears the manual kind', async () => {
  const s = { sources: [srcManual], view: 'settings', setTab: 'sources' };
  const c = sourceCtx(s);
  const rows = [Object.assign({}, srcManual, { kind: 'preinstalled', kindSource: 'auto' })];
  c.invoke = async (command, args) => { c.calls.push([command, args]); return command === 'source_meta_set' ? rows : null; };
  c.srcTwinReset = () => {};
  c.loadCatalog = () => new Promise(() => {});
  vm.runInContext(fn(app, 'act'), c);
  await c.act({ dataset: { act: 'source-kind', url: srcManual.url, kind: '' } });
  assert.deepEqual(JSON.parse(JSON.stringify(c.calls)), [['source_meta_set', { url: srcManual.url, patch: { kind: null } }]]);
  assert.equal(s.sources, rows);
});

test('a refused classification says why and changes nothing', async () => {
  const s = { sources: [srcManual], view: 'settings', setTab: 'sources' };
  const c = sourceCtx(s);
  c.invoke = async () => { throw new Error('The source list could not be written.'); };
  const failures = [];
  c.fail = (e) => failures.push(e);
  const sections = [];
  c.setSection = (k, fade) => { sections.push([k, fade]); };
  let catalogs = 0;
  c.loadCatalog = async () => { catalogs++; };
  vm.runInContext(fn(app, 'act'), c);
  await c.act({ dataset: { act: 'source-kind', url: srcManual.url, kind: 'scene' } });
  assert.equal(failures.length, 1);
  assert.equal(s.sources[0].kind, 'repack');
  assert.deepEqual(sections, []);
  assert.equal(catalogs, 0);
});

// The finished-download decision, with the parts around it stubbed plain (the twins-badges way).
function installCtx() {
  const c = vm.createContext({
    S: { library: {}, jobs: {}, owned: {}, settings: { ui: {} } },
    t: (x) => x,
    tf: (x, values) => x.replace(/\{(\w+)\}/g, (_, k) => values[k]),
    esc: (v) => String(v == null ? '' : v),
    invoke: async () => null,
    status: () => 'get', savedSoon: () => false, soonNoteText: () => 'Soon note', isSaved: () => false,
    cardOpts: () => ({}), needsSetup: () => false, setupDone: () => false, easyTag: () => false,
    verGroup: () => null, favMark: () => '', coverLabel: () => '', coverLabelPush: () => '',
    pic: () => '', thumbOf: (v) => v, tileThumb: () => 160, media: (v) => v, pct: () => 50,
    WRENCH: '[wrench]', DISC_S: '[disc]', LAYERS: '[layers]', SAVE_ICON: () => '',
    tn: (n, one, many) => (n === 1 ? one : many), fmtNum: String,
  });
  vm.runInContext([konst('SOURCE_KINDS'), fn(app, 'sourceKindLabel'), fn(app, 'sourceInstallDone')].join('\n'), c);
  return c;
}

test('a package that arrived ready skips the setup ask and says it is ready to play', async () => {
  const c = installCtx();
  const asked = [];
  c.matchSource = async (id, name) => { asked.push([id, name]); };
  const toasts = [];
  c.invoke = async (command, args) => { c.calls = c.calls || []; c.calls.push([command, args]); return command === 'source_copy_ready' ? true : null; };
  await c.sourceInstallDone('g1', 'Some Game', (m) => toasts.push(m));
  assert.deepEqual(JSON.parse(JSON.stringify(c.calls)), [['source_copy_ready', { id: 'g1' }]]);
  assert.deepEqual(toasts, ['Ready to play.']);
  assert.deepEqual(asked, []);
});

test('a package that is not ready goes on to the matching ask, with no toast of its own', async () => {
  const c = installCtx();
  const asked = [];
  c.matchSource = async (id, name) => { asked.push([id, name]); };
  const toasts = [];
  c.invoke = async () => false;
  await c.sourceInstallDone('g1', 'Some Game', (m) => toasts.push(m));
  assert.deepEqual(asked, [['g1', 'Some Game']]);
  assert.deepEqual(toasts, []);
});

test('trouble asking falls back to the matching ask, as before', async () => {
  const c = installCtx();
  const asked = [];
  c.matchSource = async (id, name) => { asked.push([id, name]); };
  const toasts = [];
  c.invoke = async () => { throw new Error('The core could not be asked.'); };
  await c.sourceInstallDone('g1', 'Some Game', (m) => toasts.push(m));
  assert.deepEqual(asked, [['g1', 'Some Game']]);
  assert.deepEqual(toasts, []);
});

test('the finished-download decision sends source games through the ready check', () => {
  const doneHandler = app.slice(app.indexOf('onInstall(({ payload: p })'), app.indexOf("T.event.listen('game'"));
  assert.match(doneHandler, /if \(byId\(id\) && byId\(id\)\.source\) return sourceInstallDone\(id, name, doneToast\);/);
});

test('a cover shows its source\'s kind as a badge, and the source-badge switch leaves it', () => {
  const draw = (a, opts) => {
    const c = installCtx();
    // The real cardOpts() defaults (source and status badges on), so a bare draw shows both.
    c.cardOpts = () => opts || { source: true, status: true };
    vm.runInContext(fn(app, 'poster'), c);
    return c.poster(a, false, 0, false, 0, 0, '');
  };
  const game = { id: 'g1', name: 'Hell Gate', source: 'Some Source', source_kind: 'repack' };
  const both = draw(game);
  assert.match(both, /badge tl src">Some Source</);
  assert.match(both, /badge tl kind">Repack</);
  // The kind badge is information, not the source's identity: the switch hides the name only.
  const nameless = draw(game, { source: false });
  assert.doesNotMatch(nameless, /badge tl src/);
  assert.match(nameless, /badge tl kind">Repack</);
  // No kind from the core: no badge, and the poster is untouched.
  const plain = draw({ id: 'g2', name: 'Plain Game', source: 'Some Source' });
  assert.match(plain, /badge tl src">Some Source</);
  assert.doesNotMatch(plain, /badge tl kind/);
});
