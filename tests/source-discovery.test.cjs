const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8');
const fn = (src, name) => src.match(new RegExp(`^function ${name}\\([^]*?^}`, 'm'))[0];

// Settings → Download sources → Discover sources, drawn from the real file. The core's
// answers are fixtures on S here; nothing renders by asking for them.
function context(s, listAnswer) {
  const calls = [];
  const c = vm.createContext({
    S: s || {},
    t: (x) => x,
    tf: (x, values) => x.replace(/\{(\w+)\}/g, (_, k) => values[k]),
    esc: (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])),
    URL,
    invoke: async (command, args) => { calls.push([command, args]); return command === 'registry_list' ? listAnswer : null; },
    setSection: () => {},
  });
  c.calls = calls;
  c.group = (title, body) => `<section><h3>${title}</h3>${body}</section>`;
  c.row = (b, sub, ctl) => `<div class="set-row"><b>${c.esc(b)}</b><span>${c.esc(sub)}</span>${ctl}</div>`;
  vm.runInContext(['registryUrlKey', 'sourceDiscoveryGroup'].map((name) => fn(app, name)).join('\n'), c);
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
