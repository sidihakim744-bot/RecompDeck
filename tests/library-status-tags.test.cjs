const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8');
function fn(name) {
  const start = app.indexOf(`function ${name}(`);
  assert.ok(start >= 0, name);
  let i = app.indexOf('{', start), depth = 0;
  for (; i < app.length; i++) {
    if (app[i] === '{') depth++;
    if (app[i] === '}' && --depth === 0) break;
  }
  return app.slice(start, i + 1);
}
const plain = (x) => JSON.parse(JSON.stringify(x));
const parentId = (id) => String(id).split('--')[0];
const esc = (x) => String(x ?? '');

// The status and tag helpers, as they run in the launcher.
function helpersCtx(s) {
  const c = vm.createContext({
    S: s, parentId, t: (x) => x, esc, uniq: (a) => [...new Set(a.filter(Boolean))],
    libApp: (g) => ({ id: g.id, name: g.id }),
  });
  vm.runInContext([
    app.match(/^const USER_STATUSES = .*$/m)[0],
    ...['normGameTags', 'gameTagsOf', 'myTagsUsed', 'hasMyTag', 'normUserStatus', 'gameStatusOf', 'myTagRow'].map(fn),
    app.match(/^const userStatusLabel = .*$/m)[0],
  ].join('\n'), c);
  return c;
}
const libState = () => ({
  library: {
    g1: { id: 'g1', user_status: 'playing', last_played: 30 },
    g2: { id: 'g2', user_status: 'finished', last_played: 20 },
    g3: { id: 'g3', last_played: 10 },
  },
  settings: { ui: { game_tags: { g2: ['Cozy'], g3: ['cozy', 'Mine'] } } },
  updates: {}, jobs: {}, owned: {}, setup: {}, lq: '', lib: { filter: 'all', sort: 'played', origin: '', status: '', tag: '' },
});

test('a status the core saved is the game status; missing or unknown reads as none', () => {
  const s = libState();
  const c = helpersCtx(s);
  assert.equal(c.gameStatusOf('g1'), 'playing');
  assert.equal(c.gameStatusOf('g3'), 'none');
  assert.equal(c.gameStatusOf('absent'), 'none');
  assert.equal(c.normUserStatus('backlog'), 'backlog');
  assert.equal(c.normUserStatus('dropped'), 'none');
  assert.equal(c.normUserStatus(undefined), 'none');
});

test('your tags are counted once per game, most used first', () => {
  const c = helpersCtx(libState());
  assert.deepEqual(plain(c.myTagsUsed()), [{ tag: 'Cozy', n: 2 }, { tag: 'Mine', n: 1 }]);
  assert.equal(c.hasMyTag('g3', 'COZY'), true);
  assert.equal(c.hasMyTag('g1', 'cozy'), false);
  assert.equal(c.hasMyTag('g3', ''), false);
});

test('home gets one row for the most used tag, and none for a tag on a single game', () => {
  const c = helpersCtx(libState());
  const row = c.myTagRow();
  assert.equal(row.tag, 'Cozy');
  assert.deepEqual(plain(row.list.map((a) => a.id)), ['g2', 'g3']);
  const one = helpersCtx({ library: { g1: { id: 'g1' } }, settings: { ui: { game_tags: { g1: ['Solo'] } } } });
  assert.equal(one.myTagRow(), null);
});

function menuCtx(s) {
  const c = vm.createContext({
    // gameMenu gates its "Report to RecompDeck" entry behind get_state's "server" (net.rs); these
    // tests run with a server present (server-off hiding is in server-off.test.cjs).
    serverOn: () => true,
    S: s, t: (x) => x, esc, parentId,
    byId: () => null, status: () => 'installed', startWithItem: () => [], pins: () => [],
    isSaved: () => false, isHidden: () => false, projectItem: () => [], newPrepOpts: () => [],
    canSetUpAgain: () => false, hasOwnPlaytime: () => false, favs: () => [], window: {},
    followLink: () => '', devReportItem: () => [],
  });
  vm.runInContext([
    app.match(/^const USER_STATUSES = .*$/m)[0],
    ...['normUserStatus', 'gameStatusOf'].map(fn),
    app.match(/^const userStatusLabel = .*$/m)[0],
    fn('gameMenu'),
  ].join('\n'), c);
  return c;
}

test('the game menu offers Status with the current one checked', () => {
  const c = menuCtx(libState());
  const menu = plain(vm.runInContext("gameMenu('g1')", c));
  const item = menu.find((x) => x && x.label === 'Status');
  assert.ok(item, 'a Status entry');
  assert.deepEqual(item.sub.map((x) => [x.k, x.check]), [['none', false], ['playing', true], ['finished', false], ['backlog', false]]);
  const bare = plain(vm.runInContext("gameMenu('g3')", c)).find((x) => x && x.label === 'Status');
  assert.deepEqual(bare.sub.filter((x) => x.check).map((x) => x.k), ['none']);
  const gone = plain(vm.runInContext("gameMenu('absent')", c));
  assert.equal(gone.some((x) => x && x.label === 'Status'), false, 'no status before it is installed');
});

test('picking a status saves it through set_game_options', async () => {
  const s = libState();
  const calls = [];
  const c = menuCtx(s);
  Object.assign(c, {
    window: {}, closeMenu: () => {}, render: () => {}, fail: (e) => { throw e; },
    toast: (m) => calls.push(['toast', m]),
    tf: (text, v) => text.replace(/\{(\w+)\}/g, (_, k) => v[k]),
    invoke: async (command, args) => { calls.push([command, args]); return { id: args.id, user_status: args.userStatus }; },
  });
  vm.runInContext('async ' + fn('act'), c);
  await c.act({ dataset: { act: 'status', id: 'g2--sub', k: 'backlog' } }, {});
  assert.deepEqual(plain(calls[0]), ['set_game_options', { id: 'g2', args: null, autoUpdate: null, userStatus: 'backlog' }]);
  assert.equal(s.library.g2.user_status, 'backlog');
});

function libListCtx(s) {
  const c = helpersCtx(s);
  Object.assign(c, {
    libRecs: () => Object.values(s.library), savedItems: () => [], needsCopySetup: () => false,
    favs: () => [], byId: (id) => ({ id, name: id, origin: 'pc' }), index: () => ({ titles: new Map() }),
    gamePlaytime: () => null, libSizeCmp: () => () => 0,
  });
  c.libApp = (g) => ({ id: g.id, name: g.id, origin: 'pc' });
  vm.runInContext([fn('libFilterOk'), fn('libList')].join('\n'), c);
  return c;
}

test('the Library filters by status in one click, and back off', () => {
  const s = libState();
  const c = libListCtx(s);
  s.lib.status = 'playing';
  assert.deepEqual(plain(c.libList().map((x) => x.g.id)), ['g1']);
  s.lib.status = 'finished';
  assert.deepEqual(plain(c.libList().map((x) => x.g.id)), ['g2']);
  s.lib.status = '';
  assert.equal(c.libList().length, 3);
});

test('the Library filters by one of your tags, whatever its case', () => {
  const s = libState();
  const c = libListCtx(s);
  s.lib.tag = 'cozy';
  assert.deepEqual(plain(c.libList().map((x) => x.g.id)).sort(), ['g2', 'g3']);
  s.lib.tag = 'Mine';
  assert.deepEqual(plain(c.libList().map((x) => x.g.id)), ['g3']);
});

test('a status or tag filter with no games left goes back to all', () => {
  const s = libState();
  const c = libListCtx(s);
  s.lib.status = 'playing';
  delete s.library.g1;
  c.libList();
  assert.equal(s.lib.status, '');
  s.lib.tag = 'Cozy';
  s.settings.ui.game_tags = {};
  c.libList();
  assert.equal(s.lib.tag, '');
});

test('the Library page shows status and tag chips with their counts', () => {
  const s = libState();
  const c = libListCtx(s);
  Object.assign(c, {
    tn: (n, one, many) => (n === 1 ? one : many), fmtNum: String, gameCount: (list) => list.length,
    STAR: '*', BRANCH_S: '', SEARCH: '', devOn: () => false, originName: () => 'PC',
    rescanSection: () => '', libraryGrid: () => '', libWide: () => false, libTile: () => 168,
  });
  vm.runInContext(fn('pageLibrary'), c);
  const html = c.pageLibrary();
  assert.match(html, /data-act="libstatus" data-f="playing"/);
  assert.match(html, /data-act="libstatus" data-f="finished"/);
  assert.doesNotMatch(html, /data-act="libstatus" data-f="backlog"/);
  assert.match(html, /data-act="libtag" data-f="Cozy"/);
  assert.match(html, /data-act="libtag" data-f="Mine"/);
});

function posterCtx(s) {
  const c = vm.createContext({
    S: s, t: (x) => x, tf: (x) => x, esc, parentId,
    status: () => 'get', savedSoon: () => false, soonNoteText: () => '', isSaved: () => false,
    cardOpts: () => ({}), needsSetup: () => false, setupDone: () => false, easyTag: () => false,
    verGroup: () => null, favMark: () => '', coverLabel: () => '', coverLabelPush: () => '',
    pic: () => '', thumbOf: (v) => v, tileThumb: () => 160, media: (v) => v, pct: () => 50,
    WRENCH: '', DISC_S: '', LAYERS: '', SAVE_ICON: () => '', tn: (n, a, b) => (n === 1 ? a : b), fmtNum: String,
  });
  vm.runInContext([
    app.match(/^const USER_STATUSES = .*$/m)[0],
    ...['normUserStatus', 'gameStatusOf'].map(fn),
    app.match(/^const userStatusLabel = .*$/m)[0],
    fn('poster'),
  ].join('\n'), c);
  return c;
}

test('the status badge shows on a Library tile and nowhere else', () => {
  const s = libState();
  s.library.g1 = { id: 'g1', user_status: 'backlog' };
  const c = posterCtx(s);
  const a = { id: 'g1', name: 'Game One', cover: 'c.jpg' };
  const lib = c.poster(a, true, 0, false, 0, 0, '', true);
  assert.match(lib, /badge tl" title="Status">Backlog</);
  const plainTile = c.poster(a, true, 0, false, 0, 0, '');
  assert.doesNotMatch(plainTile, /Backlog</);
  const discover = c.poster(a, false, 0, false, 0, 0, '');
  assert.doesNotMatch(discover, /Backlog</);
});
