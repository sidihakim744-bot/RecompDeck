const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8');
const fn = (src, name) => src.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^}`, 'm'))[0];

// Settings → Download sources → Discover sources, drawn from the real file. The core's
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
  vm.runInContext(['registryUrlKey', 'registryBrowseEntries', 'registrySearchEntries', 'registryPickedEntries', 'registrySetPicked', 'registryForgetPicked', 'registryForgetSearchPicked', 'addSelectedRegistrySources', 'sourceDiscoveryGroup'].map((name) => fn(app, name)).join('\n'), c);
  return c;
}

const proposed = { id: 'hydra-library', name: 'Hydra Library (community)', kind: 'directory', url: 'https://api.hydralibrary.com/sources', enabled: false, default: true };
const on = { id: 'r1', name: 'Example Directory', kind: 'custom', url: 'https://example.com/api', enabled: true, default: false };

test('the proposed registry starts off, with the community warning and no fetch at all', () => {
  const c = context({ registries: [proposed] });
  const html = c.sourceDiscoveryGroup(c.group, c.row);
  assert.match(html, /<h3>Discover Sources<\/h3>/);
  assert.match(html, /Community catalogue — not official, as-is\. Check a source before you add it\./);
  assert.match(html, /data-act="registry-toggle" data-id="hydra-library">Enable<\/button>/);
  assert.match(html, /· Off/);
  assert.match(html, /id="registry-url" type="url"/);
  assert.doesNotMatch(html, /registry-browse|registry-add-source/);
  assert.deepEqual(c.calls, []);
});

test('browsed sources show their statuses as listed, and Added ones cannot be added again', () => {
  const c = context({
    registries: [on],
    registryBrowse: {
      r1: {
        items: [
          { name: 'Alpha Sources', url: 'https://example.com/a.json', gamesCount: 42, description: 'A fictional list.', status: ['Trusted', 'Use At Your Own Risk'], alreadyAdded: false },
          { name: 'Beta Sources', url: 'https://example.com/b.json', status: [], alreadyAdded: true },
        ],
      },
    },
  });
  const html = c.sourceDiscoveryGroup(c.group, c.row);
  assert.match(html, />Trusted</);
  assert.match(html, />Use At Your Own Risk</);
  assert.match(html, /42 games/);
  assert.match(html, /A fictional list\./);
  assert.match(html, /data-act="registry-add-source" data-url="https:\/\/example\.com\/a\.json">Add<\/button>/);
  assert.match(html, /<button type="button" class="btn sm" disabled>Added<\/button>/);
  assert.doesNotMatch(html, /registry-add-source" data-url="https:\/\/example\.com\/b\.json"/);
  assert.deepEqual(c.calls, []);
});

test('an enabled registry that was never browsed offers Search and fetches nothing on render', () => {
  const c = context({ registries: [on] });
  const html = c.sourceDiscoveryGroup(c.group, c.row);
  assert.match(html, /id="registry-q-r1" type="search"/);
  assert.match(html, /data-act="registry-browse" data-id="r1">Search<\/button>/);
  assert.doesNotMatch(html, /registry-add-source|Reading the registry/);
  assert.deepEqual(c.calls, []);
});

test('a registry being read says so, without entries', () => {
  const c = context({ registries: [on], registryBrowse: { r1: { loading: true } } });
  const html = c.sourceDiscoveryGroup(c.group, c.row);
  assert.match(html, /Reading the registry…/);
  assert.doesNotMatch(html, /registry-add-source/);
});

test('a registry that could not be read shows the core’s error, not a crash', () => {
  const c = context({ registries: [on], registryBrowse: { r1: { error: 'The registry answered 403.' } } });
  const html = c.sourceDiscoveryGroup(c.group, c.row);
  assert.match(html, /Couldn&#39;t read the registry\./);
  assert.match(html, /The registry answered 403\./);
});

test('opening the group asks for the registry list once, and never browses', async () => {
  const c = context({}, [proposed]);
  const first = c.sourceDiscoveryGroup(c.group, c.row);
  assert.match(first, /Reading your registries…/);
  await new Promise((res) => setImmediate(res));
  assert.equal(c.S.registries.length, 1);
  c.sourceDiscoveryGroup(c.group, c.row);
  assert.deepEqual(c.calls, [['registry_list', undefined]]);
});

test('two spellings of one source link have one key', () => {
  const c = context({ registries: [] });
  assert.equal(c.registryUrlKey('https://Example.COM:443/a.json/'), c.registryUrlKey('https://example.com/a.json'));
  assert.notEqual(c.registryUrlKey('https://example.com/b.json'), c.registryUrlKey('https://example.com/a.json'));
  assert.equal(c.registryUrlKey('not a link'), 'not a link');
});

const browsed = () => ({
  registries: [on],
  sources: [],
  registryBrowse: {
    r1: {
      items: [
        { name: 'Alpha Sources', url: 'https://example.com/a.json', status: [], alreadyAdded: false },
        { name: 'Bad Sources', url: 'https://example.com/bad.json', status: [], alreadyAdded: false },
        { name: 'Gamma Sources', url: 'https://example.com/c.json', status: [], alreadyAdded: false },
        { name: 'Beta Sources', url: 'https://example.com/b.json', status: [], alreadyAdded: true },
      ],
    },
  },
});

test('every not-yet-added source has a checkbox, Added ones have none, and Add selected starts disabled', () => {
  const c = context(browsed());
  const html = c.sourceDiscoveryGroup(c.group, c.row);
  assert.equal((html.match(/registry-select-source"/g) || []).length, 3);
  assert.match(html, /registry-select-source" data-url="https:\/\/example\.com\/a\.json"/);
  assert.doesNotMatch(html, /registry-select-source" data-url="https:\/\/example\.com\/b\.json"/);
  assert.match(html, /data-act="registry-add-selected" disabled>Add selected \(0\)<\/button>/);
  assert.deepEqual(c.calls, []);
});

test('ticking sources through the click action checks them and enables Add selected (2)', async () => {
  const c = context(browsed());
  vm.runInContext(fn(app, 'act'), c);
  await c.act({ dataset: { act: 'registry-select-source', url: 'https://example.com/a.json' }, checked: true });
  await c.act({ dataset: { act: 'registry-select-source', url: 'https://example.com/c.json' }, checked: true });
  const html = c.sourceDiscoveryGroup(c.group, c.row);
  assert.match(html, /registry-select-source" data-url="https:\/\/example\.com\/a\.json"[^>]* checked>/);
  assert.match(html, /registry-select-source" data-url="https:\/\/example\.com\/c\.json"[^>]* checked>/);
  assert.match(html, /data-act="registry-add-selected">Add selected \(2\)<\/button>/);
  assert.deepEqual(c.calls, []);
});

test('while a lot is adding, the button reads Adding… and stays disabled', () => {
  const s = browsed();
  s.registryAdding = true;
  const c = context(s);
  c.registrySetPicked('https://example.com/a.json', true);
  const html = c.sourceDiscoveryGroup(c.group, c.row);
  assert.match(html, /data-act="registry-add-selected" disabled>Adding…<\/button>/);
  assert.match(html, /registry-select-source" data-url="https:\/\/example\.com\/a\.json"[^>]* disabled>/);
});

test('Add selected adds each ticked source once, in turn, and reports each on its own row', async () => {
  const s = browsed();
  const c = context(s);
  vm.runInContext(fn(app, 'act'), c);
  const calls = [];
  let active = 0, maxActive = 0;
  c.addSourceByUrl = async (url, quiet) => {
    calls.push([url, quiet]);
    active++; maxActive = Math.max(maxActive, active);
    await new Promise((res) => setImmediate(res));
    active--;
    if (url.endsWith('bad.json')) return 'The source answered 403.';
    c.S.sources.push({ url });
    return null;
  };
  await c.act({ dataset: { act: 'registry-select-source', url: 'https://example.com/a.json' }, checked: true });
  await c.act({ dataset: { act: 'registry-select-source', url: 'https://example.com/bad.json' }, checked: true });
  await c.act({ dataset: { act: 'registry-select-source', url: 'https://example.com/c.json' }, checked: true });
  await c.act({ dataset: { act: 'registry-add-selected' } });
  assert.deepEqual(calls.map((x) => x[0]), ['https://example.com/a.json', 'https://example.com/bad.json', 'https://example.com/c.json']);
  assert.ok(calls.every((x) => x[1] === true));
  assert.equal(maxActive, 1);
  const items = s.registryBrowse.r1.items;
  assert.equal(items[0].alreadyAdded, true);
  assert.equal(items[2].alreadyAdded, true);
  assert.equal(items[1].alreadyAdded, false);
  assert.equal(items[1].addError, 'The source answered 403.');
  const html = c.sourceDiscoveryGroup(c.group, c.row);
  assert.match(html, /The source answered 403\./);
  assert.match(html, /2 added, 1 failed/);
  assert.match(html, /data-act="registry-add-selected">Add selected \(1\)<\/button>/);
  assert.doesNotMatch(html, /registry-select-source" data-url="https:\/\/example\.com\/a\.json"/);
  assert.deepEqual(c.calls, []);
});

test('Add selected with nothing ticked adds nothing', async () => {
  const c = context(browsed());
  let called = 0;
  c.addSourceByUrl = async () => { called++; return null; };
  await c.addSelectedRegistrySources();
  assert.equal(called, 0);
  assert.equal(c.S.registryAddSummary || null, null);
});

const down = { id: 'r2', name: 'Down Directory', kind: 'custom', url: 'https://example.com/down-api', enabled: true, default: false };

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
  const html = c.sourceDiscoveryGroup(c.group, c.row);
  assert.match(html, /Search all registries/);
  assert.match(html, /id="registry-q-all" type="search"/);
  assert.match(html, /data-act="registry-search-all">Search<\/button>/);
  assert.match(html, /From Example Directory, Other Directory/);
  assert.match(html, /Down Directory registry did not answer\./);
  assert.doesNotMatch(html, /The registry answered 403\./);
  assert.match(html, />Trusted</);
  assert.match(html, /42 games/);
  assert.match(html, /data-act="registry-add-source" data-url="https:\/\/example\.com\/a\.json">Add<\/button>/);
  assert.match(html, /registry-select-source" data-url="https:\/\/example\.com\/a\.json"/);
  assert.doesNotMatch(html, /registry-select-source" data-url="https:\/\/example\.com\/b\.json"/);
  assert.match(html, /<button type="button" class="btn sm" disabled>Added<\/button>/);
  assert.deepEqual(c.calls, []);
});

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
  const html = c.sourceDiscoveryGroup(c.group, c.row);
  assert.match(html, /Alpha Sources/);
  assert.match(html, /From Example Directory/);
});

test('Search all registries with none turned on asks for nothing', async () => {
  const c = context({ registries: [proposed] });
  vm.runInContext(fn(app, 'act'), c);
  await c.act({ dataset: { act: 'registry-search-all' } });
  assert.deepEqual(c.calls, []);
  const html = c.sourceDiscoveryGroup(c.group, c.row);
  assert.match(html, /No registry is turned on\./);
});

test('Add and Add selected work on the merged list', async () => {
  const s = {
    registries: [on],
    sources: [],
    registrySearch: {
      entries: [
        { name: 'Alpha Sources', url: 'https://example.com/a.json', status: [], alreadyAdded: false, registries: ['Example Directory'], registry: 'Example Directory' },
        { name: 'Bad Sources', url: 'https://example.com/bad.json', status: [], alreadyAdded: false, registries: ['Example Directory'], registry: 'Example Directory' },
        { name: 'Gamma Sources', url: 'https://example.com/c.json', status: [], alreadyAdded: false, registries: ['Example Directory'], registry: 'Example Directory' },
      ],
      registries: [{ id: 'r1', name: 'Example Directory', ok: true, error: null, count: 3 }],
    },
  };
  const c = context(s);
  vm.runInContext(fn(app, 'act'), c);
  const calls = [];
  c.addSourceByUrl = async (url) => {
    calls.push(url);
    if (url.endsWith('bad.json')) return 'The source answered 403.';
    c.S.sources.push({ url });
    return null;
  };
  await c.act({ dataset: { act: 'registry-add-source', url: 'https://example.com/a.json' } });
  assert.equal(s.registrySearch.entries[0].alreadyAdded, true);
  await c.act({ dataset: { act: 'registry-select-source', url: 'https://example.com/bad.json' }, checked: true });
  await c.act({ dataset: { act: 'registry-select-source', url: 'https://example.com/c.json' }, checked: true });
  await c.act({ dataset: { act: 'registry-add-selected' } });
  assert.deepEqual(calls, ['https://example.com/a.json', 'https://example.com/bad.json', 'https://example.com/c.json']);
  assert.equal(s.registrySearch.entries[2].alreadyAdded, true);
  assert.equal(s.registrySearch.entries[1].alreadyAdded, false);
  assert.equal(s.registrySearch.entries[1].addError, 'The source answered 403.');
  const html = c.sourceDiscoveryGroup(c.group, c.row);
  assert.match(html, /The source answered 403\./);
  assert.match(html, /1 added, 1 failed/);
  assert.deepEqual(c.calls, []);
});

test('forgetting a registry drops its ticks, and unticking drops a source', () => {
  const s = browsed();
  s.registries = [on, { id: 'r2', name: 'Other Registry', kind: 'custom', url: 'https://example.com/other-reg', enabled: true, default: false }];
  s.registryBrowse.r2 = { items: [{ name: 'Other Sources', url: 'https://example.com/other.json', status: [], alreadyAdded: false }] };
  const c = context(s);
  c.registrySetPicked('https://example.com/a.json', true);
  c.registrySetPicked('https://example.com/other.json', true);
  c.registryForgetPicked('r1');
  assert.equal(c.registryPickedEntries().map((e) => e.url).join(','), 'https://example.com/other.json');
  c.registrySetPicked('https://example.com/other.json', false);
  assert.equal(c.registryPickedEntries().length, 0);
});
