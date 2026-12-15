// Lifecycle events to plugin pages (game.installed / game.updated / game.played): the core picks
// who hears an install or update ending, a game starting says "played" on the core's "game" word,
// and plugins.js — the only road to a plugin page — checks again before anything goes on: a plugin
// that's off, under the kill switch, or that never asked for "events" hears nothing.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'ui', 'plugins.js'), 'utf8');
const plain = (x) => JSON.parse(JSON.stringify(x));

function plug(id, permissions, enabled = true) {
  return { manifest: { id, name: id, permissions }, enabled, sites: [] };
}

async function page(plugins, frameIds, allOff = false) {
  const sent = [], handlers = {};
  const frames = frameIds.map((id) => ({
    dataset: { id },
    contentWindow: { postMessage: (msg) => sent.push({ id, msg }) },
  }));
  const ctx = vm.createContext({
    S: { plugins: { all_off: false, plugins: [] }, settings: { ui: {} }, library: {}, view: 'home', jobs: {}, version: 'test', os: 'linux' },
    N_: (x) => x, t: (x) => x,
    tf: (s, v) => s.replace(/\{(\w+)\}/g, (m, k) => (k in v ? v[k] : m)),
    esc: (x) => String(x ?? ''),
    invoke: async () => ({ all_off: false, plugins: [] }),
    T: { event: { listen: (name, fn) => { handlers[name] = fn; } } },
    $: () => null,
    $$: (sel) => (String(sel).includes('iframe') ? frames : []),
    CSS: { escape: (x) => x },
    libApp: () => null,
    document: { addEventListener: () => {}, documentElement: { lang: 'en' }, body: {} },
    addEventListener: () => {},
    window: {}, console, setTimeout, clearTimeout,
  });
  vm.runInContext(src, ctx);
  // Let the plugin_list loadPlugins() at the end of the file settle, then set the stage per test.
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  ctx.S.plugins = { all_off: allOff, plugins };
  return { ctx, sent, handlers };
}

test('a core lifecycle word reaches only an on plugin that asked for events', async () => {
  const p = await page([
    plug('asked', ['events']),
    plug('not-asked', ['library.read']),
    plug('off', ['events'], false),
  ], ['asked', 'not-asked', 'off']);
  p.handlers['plugin-lifecycle']({
    payload: {
      to: ['asked', 'not-asked', 'off'],
      data: { type: 'game.installed', gameId: 'my-game', name: 'My Game', version: 'v1', path: '/home/player/secret', token: 'sekrit' },
    },
  });
  assert.equal(p.sent.length, 1);
  assert.equal(p.sent[0].id, 'asked');
  // Only the picked fields go on: no folder path, no token, whatever the word carried.
  assert.deepEqual(plain(p.sent[0].msg), {
    rl: 1, event: 'lifecycle',
    data: { type: 'game.installed', gameId: 'my-game', name: 'My Game', version: 'v1' },
  });
});

test('the kill switch, and a core word that did not pick the plugin, both silence it', async () => {
  const data = { type: 'game.updated', gameId: 'my-game', name: 'My Game', version: 'v2' };
  const killed = await page([plug('asked', ['events'])], ['asked'], true);
  killed.handlers['plugin-lifecycle']({ payload: { to: ['asked'], data } });
  const unpicked = await page([plug('asked', ['events'])], ['asked']);
  unpicked.handlers['plugin-lifecycle']({ payload: { to: ['someone-else'], data } });
  assert.deepEqual(killed.sent, []);
  assert.deepEqual(unpicked.sent, []);
});

test('a game starting is a played lifecycle event, and still the old game event for library.read', async () => {
  const p = await page([
    plug('hears-events', ['events']),
    plug('sees-library', ['library.read']),
  ], ['hears-events', 'sees-library']);
  p.ctx.S.library = { 'my-game': { name: 'My Game', tag: 'v2', version: '2' } };
  p.handlers.game({ payload: { id: 'my-game', state: 'running' } });
  const byId = {};
  for (const s of p.sent) (byId[s.id] = byId[s.id] || []).push(plain(s.msg));
  assert.deepEqual(byId['hears-events'], [{
    rl: 1, event: 'lifecycle',
    data: { type: 'game.played', gameId: 'my-game', name: 'My Game', version: 'v2' },
  }]);
  assert.deepEqual(byId['sees-library'].map((m) => m.event), ['game']);

  // Closing is no lifecycle event (there is no game.uninstalled or game.stopped word).
  p.sent.length = 0;
  p.handlers.game({ payload: { id: 'my-game', state: 'stopped', secs: 5, code: 0 } });
  assert.deepEqual(p.sent.filter((s) => s.id === 'hears-events'), []);
  assert.deepEqual(p.sent.filter((s) => s.id === 'sees-library').map((s) => s.msg.data.state), ['stopped']);
});

test('an unknown lifecycle kind, or a payload with no game, is ignored', async () => {
  const p = await page([plug('asked', ['events'])], ['asked']);
  p.handlers['plugin-lifecycle']({ payload: { to: ['asked'], data: { type: 'game.uninstalled', gameId: 'my-game' } } });
  p.handlers['plugin-lifecycle']({ payload: { to: ['asked'], data: { type: 'game.installed' } } });
  p.handlers['plugin-lifecycle']({ payload: { to: ['asked'], data: null } });
  assert.deepEqual(p.sent, []);
});

test('a plugin whose page is not open hears nothing, and nothing is kept for later', async () => {
  const p = await page([plug('asked', ['events'])], []);
  p.handlers['plugin-lifecycle']({ payload: { to: ['asked'], data: { type: 'game.installed', gameId: 'my-game' } } });
  assert.deepEqual(p.sent, []);
});
