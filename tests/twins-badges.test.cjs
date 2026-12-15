const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const app = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8');

function fn(name) {
  const start = app.indexOf(`function ${name}(`);
  assert.ok(start >= 0, name);
  return app.slice(start, app.indexOf('\n}', start) + 2);
}
const esc = (x) => String(x ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const t = (s) => s;
const parentId = (id) => String(id).split('--')[0];

// poster() and the twins badge helpers, with everything around them stubbed plain.
function posterCtx(twinsMap, extraS = {}) {
  const c = vm.createContext({
    S: Object.assign({ library: {}, jobs: {}, owned: {}, settings: { ui: {} }, twinsMap }, extraS),
    t, tf: (s) => s, esc, parentId,
    CONSOLE_COLORS: { genesis: '#1f6fd1', ps2: '#3d7dd8', other: '#a7b3c4' },
    status: () => 'get', savedSoon: () => false, soonNoteText: () => 'Soon note', isSaved: () => false,
    cardOpts: () => ({}), needsSetup: (a) => !!a.setup_required, setupDone: () => false,
    easyTag: (a) => !!a._easy, verGroup: () => null, favMark: () => '', coverLabel: () => '', coverLabelPush: () => '',
    pic: () => '', thumbOf: (v) => v, tileThumb: () => 160, media: (v) => v, pct: () => 50,
    WRENCH: '[wrench]', DISC_S: '[disc]', LAYERS: '[layers]', SAVE_ICON: () => '',
    tn: (n, one, many) => (n === 1 ? one : many), fmtNum: String,
  });
  vm.runInContext([fn('twinsBadgeOf'), fn('twinsBadgeHtml'), fn('twinsAriaSuffix'), fn('poster')].join('\n'), c);
  return c;
}
const game = (o = {}) => Object.assign({ id: 'g1', name: 'Hell Gate', game: "Dante's Inferno", cover: 'c.jpg' }, o);
const have = { g1: { console: 'genesis', copies: 2 } };

test('a cover with a copy in the sources shows Available with the console dot', () => {
  const c = posterCtx(have);
  const html = vm.runInContext('poster(game, false, 0, false, 0, 0, "")', Object.assign(c, { game: game() }));
  assert.match(html, /badge bl twin have/);
  assert.match(html, /tw-sq/);
  assert.match(html, /tw-dot" style="--c:#1f6fd1"/);
  assert.match(html, />Available</);
  assert.doesNotMatch(html, /twin miss/);
});

test('a copy with no console shows Available without the dot', () => {
  const c = posterCtx({ g1: { console: null, copies: 1 } });
  const html = vm.runInContext('poster(game, false, 0, false, 0, 0, "")', Object.assign(c, { game: game() }));
  assert.match(html, /badge bl twin have/);
  assert.doesNotMatch(html, /tw-dot/);
});

test('a loaded map without the game shows the quiet Unavailable chip', () => {
  const c = posterCtx({});
  const html = vm.runInContext('poster(game, false, 0, false, 0, 0, "")', Object.assign(c, { game: game() }));
  assert.match(html, /badge bl twin miss/);
  assert.match(html, />Unavailable</);
  assert.doesNotMatch(html, /tw-sq/);
  assert.doesNotMatch(html, /Available/);
});

test('no map loaded yet shows no badge at all, never a guessed Unavailable', () => {
  const c = posterCtx(null);
  const html = vm.runInContext('poster(game, false, 0, false, 0, 0, "")', Object.assign(c, { game: game() }));
  assert.doesNotMatch(html, /twin|Available|Unavailable/);
});

test('a game already in the Library shows no badge in either state', () => {
  const c = posterCtx(have);
  c.S.library = { g1: {} };
  const html = vm.runInContext('poster(game, false, 0, false, 0, 0, "")', Object.assign(c, { game: game() }));
  assert.doesNotMatch(html, /twin|Available|Unavailable/);
});

test('a source game and a Coming Soon game show no badge', () => {
  const c = posterCtx(have);
  const html = vm.runInContext('poster(game, false, 0, false, 0, 0, "")', Object.assign(c, { game: game({ source: 'Some Source' }) }));
  assert.doesNotMatch(html, /twin|Available|Unavailable/);
  const c2 = posterCtx(have);
  const html2 = vm.runInContext('poster(game, false, 0, false, 0, 0, "")', Object.assign(c2, { game: game({ soon: true }) }));
  assert.doesNotMatch(html2, /twin|Available|Unavailable/);
});

test('a recomp that needs no original shows no badge, found or not', () => {
  const bare = game({ requires_original_game: false });
  const c = posterCtx(have);
  assert.doesNotMatch(vm.runInContext('poster(game, false, 0, false, 0, 0, "")', Object.assign(c, { game: bare })), /twin|Available|Unavailable/);
  const c2 = posterCtx({});
  assert.doesNotMatch(vm.runInContext('poster(game, false, 0, false, 0, 0, "")', Object.assign(c2, { game: bare })), /twin|Unavailable/);
});

test('no original named and none declared stays bare; an explicit declaration badges', () => {
  const unnamed = game({ game: '' });
  const c = posterCtx(have);
  assert.doesNotMatch(vm.runInContext('poster(game, false, 0, false, 0, 0, "")', Object.assign(c, { game: unnamed })), /twin|Available/);
  const c2 = posterCtx(have);
  const declared = vm.runInContext('poster(game, false, 0, false, 0, 0, "")', Object.assign(c2, { game: game({ game: '', requires_original_game: true }) }));
  assert.match(declared, /badge bl twin have/);
});

test('a game of a multi-game recomp follows its recomp entry in the map', () => {
  const c = posterCtx({ pack: { console: 'ps2', copies: 1 } });
  const b = vm.runInContext('twinsBadgeOf(sub)', Object.assign(c, { sub: game({ id: 'pack--g1' }) }));
  assert.deepEqual(JSON.parse(JSON.stringify(b)), { have: true, con: 'ps2' });
});

test('with Easy Setup on the same cover the badge stacks above it', () => {
  const c = posterCtx(have);
  const html = vm.runInContext('poster(game, false, 0, false, 0, 0, "")', Object.assign(c, { game: game({ _easy: true }) }));
  assert.match(html, /badge easy"/);
  assert.match(html, /badge bl twin have above/);
});

test('a chart cover shows only its rank, and a downloading cover its progress bar', () => {
  const c = posterCtx(have);
  const ranked = vm.runInContext('poster(game, false, 0, false, 0, 1, "")', Object.assign(c, { game: game() }));
  assert.doesNotMatch(ranked, /twin|Available/);
  const c2 = posterCtx(have, { jobs: { g1: { total: 2, done: 1 } } });
  const busy = vm.runInContext('poster(game, false, 0, false, 0, 0, "")', Object.assign(c2, { game: game() }));
  assert.match(busy, /bar-p/);
  assert.doesNotMatch(busy, /twin|Available/);
});

// tile(): the cover button's name carries the state for a screen reader.
function tileCtx(twinsMap) {
  const c = vm.createContext({
    S: { library: {}, jobs: {}, running: new Set(), uninstalling: new Set(), settings: { ui: {} }, twinsMap },
    t, tf: (s) => s, esc, parentId, poster: () => '<poster>', devOf: () => null, status: () => 'get', isSaved: () => false,
    shortName: (v) => v, osMarks: () => '', originName: (v) => v || '', verText: (v) => v,
    TICK: () => '', PLAY: '', DOWN: '', PLUS: '', DISC_S: '[disc]',
  });
  vm.runInContext([fn('twinsBadgeOf'), fn('twinsAriaSuffix'), fn('tile')].join('\n'), c);
  return c;
}
const tileGame = (o = {}) => Object.assign({ id: 'g1', name: 'Hell Gate', game: "Dante's Inferno" }, o);

test('the tile button name says the original is available, or that none is in the sources', () => {
  const c = tileCtx(have);
  const html = vm.runInContext('tile(game, {})', Object.assign(c, { game: tileGame() }));
  assert.match(html, /aria-label="Hell Gate, Original game available"/);
  const c2 = tileCtx({});
  const html2 = vm.runInContext('tile(game, {})', Object.assign(c2, { game: tileGame() }));
  assert.match(html2, /aria-label="Hell Gate, No Original in Your Sources"/);
});

test('without a loaded map the tile button name is the plain name', () => {
  const c = tileCtx(null);
  const html = vm.runInContext('tile(game, {})', Object.assign(c, { game: tileGame() }));
  assert.match(html, /aria-label="Hell Gate"/);
  assert.doesNotMatch(html, /aria-label="Hell Gate,/);
});

// refreshTwinsMap: fetched once per source signature, redrawn only on a changed answer.
function twinsCtx() {
  const calls = { twins: 0, renders: 0 };
  const st = { list: [{ url: 'a' }], map: { g1: { console: 'genesis', copies: 1 } }, failList: false, failTwins: false };
  const c = vm.createContext({
    S: { twinsMap: null, library: {} },
    window: {},
    render: () => { calls.renders++; },
    invoke: async (cmd) => {
      if (cmd === 'source_list') { if (st.failList) throw new Error('no list'); return st.list; }
      if (cmd === 'source_twins') { calls.twins++; if (st.failTwins) throw new Error('no command yet'); return st.map; }
      return null;
    },
  });
  const srcTwin = app.match(/^const SRC_TWIN = .*$/m)[0];
  vm.runInContext(['let twinsSig = "", twinsAsk = null;', srcTwin, fn('refreshTwinsMap')].join('\n'), c);
  return { c, calls, st };
}

test('the map is fetched once and a repeat ask at the same sources redraws nothing', async () => {
  const { c, calls } = twinsCtx();
  await c.refreshTwinsMap();
  assert.equal(calls.twins, 1);
  assert.equal(calls.renders, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(c.S.twinsMap)), { g1: { console: 'genesis', copies: 1 } });
  await c.refreshTwinsMap();
  assert.equal(calls.twins, 1);
  assert.equal(calls.renders, 1);
});

test('changed sources refetch, but an unchanged answer still redraws nothing', async () => {
  const { c, calls, st } = twinsCtx();
  await c.refreshTwinsMap();
  st.list = [{ url: 'a' }, { url: 'b' }];
  await c.refreshTwinsMap();
  assert.equal(calls.twins, 2);
  assert.equal(calls.renders, 1);
  st.map = {};
  await c.refreshTwinsMap();
  assert.equal(calls.twins, 2);
  st.list = [{ url: 'c' }];
  await c.refreshTwinsMap();
  assert.equal(calls.twins, 3);
  assert.equal(calls.renders, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(c.S.twinsMap)), {});
});

test('a failed twins ask stays silent with no map, and the next ask tries again', async () => {
  const { c, calls, st } = twinsCtx();
  st.failTwins = true;
  await c.refreshTwinsMap();
  assert.equal(c.S.twinsMap, null);
  assert.equal(calls.renders, 0);
  st.failTwins = false;
  await c.refreshTwinsMap();
  assert.equal(calls.twins, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(c.S.twinsMap)), { g1: { console: 'genesis', copies: 1 } });
});

test('a failed source list asks for no map and shows no badge state', async () => {
  const { c, calls, st } = twinsCtx();
  st.failList = true;
  await c.refreshTwinsMap();
  assert.equal(calls.twins, 0);
  assert.equal(c.S.twinsMap, null);
  assert.equal(calls.renders, 0);
});
