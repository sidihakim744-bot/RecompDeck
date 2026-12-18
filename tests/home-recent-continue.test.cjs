// Recently Viewed (go('game') feeds settings.ui.recent_viewed), Home's shelf, the banner's
// Continue and Jump back in being strict: the real functions from ui/app.js and ui/games.js,
// with the page around them (menus, rendering, the core) as plain stand-ins, like
// back-closes-menus.test.cjs and home-banner.test.cjs.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const app = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8');
const games = fs.readFileSync(path.join(__dirname, '../ui/games.js'), 'utf8');
const fn = (name, src = app) => src.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^}`, 'm'))[0];
const line = (start, src = app) => {
  const i = src.indexOf(start);
  assert.ok(i >= 0, start);
  return src.slice(i, src.indexOf('\n', i));
};

// go() from the real file, with saveUi mocked the way the real one behaves: the patch is merged
// into S.settings.ui at once, and the call is recorded.
function goCtx() {
  const calls = [];
  const main = { scrollTop: 0 };
  const S = { os: 'linux', view: 'home', arg: undefined, tab: 'overview', back: [], settings: { ui: {} } };
  const c = vm.createContext({
    S, $: (q) => (q === '#main' ? main : null), $$: () => [],
    DISCOVER_PAGE: 1, window: {}, document: {},
    render: () => {}, homeMaybe: () => {}, loadLibs: () => {}, loadPads: () => {}, loadAllShots: () => {},
    saveUi: (patch, quiet) => { calls.push([patch, quiet]); Object.assign(S.settings.ui, patch); return Promise.resolve(); },
  });
  vm.runInContext(`${app.match(/^function closeMenu\(\) .*$/m)[0]}\n${line('const RECENT_VIEWED_MAX')}\n${fn('recentViewed')}\n${fn('noteViewed')}\n${fn('go')}`, c);
  return { c, calls, S };
}

test('opening game pages feeds recent_viewed, most recent first and without repeats', () => {
  const { c, calls, S } = goCtx();
  c.go('game', 'alpha');
  c.go('game', 'beta');
  c.go('game', 'alpha');
  assert.equal(S.settings.ui.recent_viewed.join(), 'alpha,beta');
  assert.equal(calls.length, 3);
  // Persisted quietly through saveUi, as adv_open is: the patch carries the same list.
  assert.equal(JSON.stringify(calls[2][0]), JSON.stringify({ recent_viewed: ['alpha', 'beta'] }));
  assert.equal(calls[2][1], true);
});

test('recent_viewed is capped, keeping the most recently opened', () => {
  const { c, S } = goCtx();
  for (let i = 1; i <= 16; i++) c.go('game', 'g' + i);
  assert.equal(S.settings.ui.recent_viewed.length, 14);
  assert.equal(S.settings.ui.recent_viewed[0], 'g16');
  assert.equal(S.settings.ui.recent_viewed.includes('g1'), false);
  assert.equal(S.settings.ui.recent_viewed.includes('g2'), false);
});

test('other pages, and a game page without an id, leave recent_viewed alone', () => {
  const { c, calls, S } = goCtx();
  c.go('discover');
  c.go('game');
  c.go('game', '');
  assert.equal(calls.length, 0);
  assert.equal(S.settings.ui.recent_viewed, undefined);
});

test('reopening the game already open does not save again', () => {
  const { c, calls } = goCtx();
  c.go('game', 'alpha');
  c.go('game', 'alpha');
  assert.equal(calls.length, 1);
});

// pageHome() from the real file (and jumpRecs from the real games.js), shelf and banner markers
// in place of tiles and art.
function homeCtx(S = {}) {
  const apps = [{ id: 'a1', name: 'Alpha', hero: '/a.jpg', cover: '/a.jpg', downloads: 10, released: '2026-01-01' }];
  const byIdMap = new Map(apps.map((a) => [a.id, a]));
  const full = Object.assign({ settings: { ui: {} }, library: {}, gameSets: {}, easy: new Set(), slide: 0, os: 'windows' }, S);
  const c = vm.createContext({
    S: full, OS_NAME: { windows: 'Windows', linux: 'Linux' }, window: {}, invoke: async () => ({}),
    esc: (s) => String(s == null ? '' : s), t: (s) => s,
    tf: (s, v) => s.replace(/\{(\w+)\}/g, (m, k) => v[k]),
    byId: (id) => byIdMap.get(id), libApp: (g) => byIdMap.get(g.id) || { id: g.id, name: g.id },
    visible: () => apps, forOS: () => true, bannerApps: () => null, turnkeyFirst: (l) => l,
    oneEach: (l) => l, uniq: (l) => [...new Set(l)], notPC: () => true, byDl: () => 0, byNew: () => 0,
    withGames: (l) => l, easyTag: () => false, haveAny: () => false,
    foundInFolders: () => [], foundSection: () => '', foundCallout: () => '',
    favs: () => [], follows: () => [], devOf: () => null, recentlyUpdated: () => [],
    trendShelf: () => '', newsSection: () => '', offlineNote: () => '', sponsBand: () => '',
    homeBanner: () => '', homeBox: () => '', homeFacts: () => '', genreShelves: () => '',
    slider: (f) => `[hero:${f.map((a) => a.id).join(',')}]`,
    downloadingApps: () => [], updatesReadyApps: () => [], platformApps: () => [],
    shelf: (key, title, list) => (list && list.length ? `[${key}:${title}:${list.map((a) => a.id).join(',')}]` : ''),
    ago: (x) => String(x),
  });
  vm.runInContext(`${app.match(/^const ART_KINDS = .*$/m)[0]}\n${fn('gameArt')}`, c);
  vm.runInContext(games, c);
  vm.runInContext([
    line('const RECENT_VIEWED_MAX'), fn('recentViewed'), fn('recentViewedApps'),
    fn('pageHome'), line('const HOME_ROWS'), fn('homePlan'), fn('homeLayout'),
  ].join('\n'), c);
  return c;
}
const home = (S) => vm.runInContext('pageHome()', homeCtx(S));

test('Recently Viewed shows on Home with the games whose pages were opened', () => {
  const html = home({ settings: { ui: { recent_viewed: ['a1'] } } });
  assert.match(html, /\[recentviewed:Recently Viewed:a1\]/);
});

test('Recently Viewed stays out while nothing was opened', () => {
  assert.doesNotMatch(home({}), /recentviewed|Recently Viewed/);
  assert.doesNotMatch(home({ settings: { ui: { recent_viewed: ['gone'] } } }), /recentviewed|Recently Viewed/);
});

test('Jump back in excludes games that were never played', () => {
  const html = home({ library: { a1: { id: 'a1', last_played: 5 }, a2: { id: 'a2', last_played: 0 } } });
  assert.match(html, /\[played:Jump back in:a1\]/);
  assert.doesNotMatch(html, /\[played:[^\]]*a2/);
  // Nothing played at all: the shelf is simply absent.
  assert.doesNotMatch(home({ library: { a2: { id: 'a2' } } }), /\[played:/);
});

// The banner slider from the real file, its slides' art and kicks mocked away.
function sliderCtx(recs) {
  const c = vm.createContext({
    S: { slide: 0, library: {} },
    esc: (s) => String(s == null ? '' : s), t: (s) => s,
    tf: (s, v) => s.replace(/\{(\w+)\}/g, (m, k) => v[k]),
    pic: (u, cls) => `<img class="${cls || ''}" src="${u || ''}">`, thumbOf: (u) => u, media: (s) => s,
    slideKick: () => '', slideTitle: (a) => a.name, based: () => '', bannerInfo: () => ({}), slideActs: () => '',
    CHEV_L: '<', CHEV_R: '>',
    jumpRecs: () => recs, libApp: (g) => ({ id: g.id, name: 'Game ' + g.id }),
  });
  vm.runInContext(fn('continueApp') + fn('slider'), c);
  c.FEAT = [{ id: 'x', name: 'X', hero: '/x.jpg', cover: '/x.jpg' }];
  return c;
}
test('the banner offers Continue for the last game played, even with one slide', () => {
  const c = sliderCtx([{ id: 'old', last_played: 10 }, { id: 'new', last_played: 99 }]);
  const html = vm.runInContext('slider(FEAT)', c);
  assert.match(html, /data-act="open" data-id="new">Continue: Game new/);
});

test('the banner has no Continue while nothing was ever played', () => {
  const c = sliderCtx([]);
  assert.doesNotMatch(vm.runInContext('slider(FEAT)', c), /Continue:/);
});
