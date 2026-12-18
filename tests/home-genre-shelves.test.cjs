// Home's genre shelves: one row per kind of game with enough games for one (the phone's rule,
// phone.js homeGenres), the kind played most on this PC first, then the biggest. Each row holds
// only that kind's games, and its See all opens Discover on the kind. The real genreShelves,
// shelf, seeAll and homePlan from ui/app.js, with tiles as id markers, like home-banner.test.cjs
// and home-recent-continue.test.cjs do.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const app = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8');

const fn = (name) => {
  const m = app.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^}`, 'm'));
  assert.ok(m, name);
  return m[0];
};
const line = (start) => {
  const i = app.indexOf(start);
  assert.ok(i >= 0, start);
  return app.slice(i, app.indexOf('\n', i));
};
const block = (start) => {
  const m = app.match(new RegExp(`^${start} [\\s\\S]*?^};`, 'm'));
  assert.ok(m, start);
  return m[0];
};

// Fixture games: whole genres, one thin genre, one with no genre and one with a kind the
// launcher doesn't know. Ids are prefixed per genre, downloads fall as the index grows.
function fixture() {
  const apps = [];
  const add = (genre, n, prefix, base) => {
    for (let i = 0; i < n; i++) apps.push({ id: `${prefix}${i}`, name: `${prefix}${i}`, genre, downloads: base - i * 10, hero: '/h.jpg', cover: '/c.jpg', systems: ['windows'] });
  };
  add('action', 6, 'act', 600);
  add('shooter', 5, 'sho', 500);
  add('racing', 4, 'rac', 400);
  add('puzzle', 3, 'puz', 300); // under the row threshold
  apps.push({ id: 'ng0', name: 'ng0', downloads: 9999, systems: ['windows'] });
  apps.push({ id: 'unk0', name: 'unk0', genre: 'horror', downloads: 9998, systems: ['windows'] });
  return apps;
}
const byIdOf = (apps) => new Map(apps.map((a) => [a.id, a]));

// genreShelves with the real shelf(), so the rows are the real markup: tiles as data-id markers.
function shelvesCtx(S = {}, apps = fixture()) {
  const byIdMap = byIdOf(apps);
  const full = Object.assign({ settings: { ui: {} }, library: {} }, S);
  const c = vm.createContext({
    S: full, esc: (s) => String(s == null ? '' : s), t: (s) => s, N_: (s) => s,
    oneEach: (l) => l, turnkeyFirst: (l) => l,
    libApp: (g) => byIdMap.get(g.id), jumpRecs: () => Object.values(full.library).filter((g) => g.last_played > 0),
    CHEV_L: '<', CHEV_R: '>',
    tile: (a) => `<button type="button" data-id="${a.id}"></button>`,
  });
  vm.runInContext([line('const GENRES'), line('const byDl'), line('const GENRE_ROW_MIN'), fn('genreShelves'), fn('shelf'), app.match(/^const seeAllBtn = .*$/m)[0]].join('\n'), c);
  c.APP = apps;
  return c;
}
const run = (c, code) => vm.runInContext(code, c);
const shelfKeys = (html) => [...html.matchAll(/data-shelf="genre:(\w+)"/g)].map((m) => m[1]);
// One shelf's tiles, as the ids they hold, from the real markup.
const shelfIds = (html, g) => {
  const m = html.match(new RegExp(`<section class="shelf" data-shelf="genre:${g}"[^]*?</section>`));
  assert.ok(m, g);
  return [...m[0].matchAll(/data-id="([^"]+)"/g)].map((x) => x[1]);
};

test('a kind of game with enough games gets a row, the biggest first', () => {
  const html = run(shelvesCtx(), 'genreShelves(APP, APP)');
  // Action 6, Shooters 5, Racing 4: rows. Puzzle 3: under the threshold, no row. The game with no
  // genre and the one with a kind the launcher doesn't know: no row either.
  assert.deepEqual(shelfKeys(html), ['action', 'shooter', 'racing']);
  assert.doesNotMatch(html, /genre:puzzle|genre:horror/);
});

test('the kind played most on this PC comes first, then the biggest', () => {
  const S = { library: { rac0: { id: 'rac0', last_played: 5, played_secs: 600 } } };
  assert.deepEqual(shelfKeys(run(shelvesCtx(S), 'genreShelves(APP, APP)')), ['racing', 'action', 'shooter']);
  // Time played adds up over the games of a kind, not over its rows.
  const two = { library: { rac0: { id: 'rac0', last_played: 5, played_secs: 100 }, sho0: { id: 'sho0', last_played: 9, played_secs: 200 } } };
  assert.deepEqual(shelfKeys(run(shelvesCtx(two), 'genreShelves(APP, APP)')), ['shooter', 'racing', 'action']);
});

test('a row only holds its own genre\'s games, most downloaded first', () => {
  const apps = fixture();
  const html = run(shelvesCtx({}, apps), 'genreShelves(APP, APP)');
  const byIdMap = byIdOf(apps);
  for (const g of ['action', 'shooter', 'racing']) {
    const ids = shelfIds(html, g);
    assert.ok(ids.length >= 4, g);
    for (const id of ids) {
      assert.equal(byIdMap.get(id).genre, g, `${id} in the ${g} row`);
      assert.notEqual(id, 'ng0');
      assert.notEqual(id, 'unk0');
    }
    const dls = ids.map((id) => byIdMap.get(id).downloads);
    assert.deepEqual(dls, [...dls].sort((x, y) => y - x), g);
  }
});

test('a row holds at most 16 games, its See all reaching the rest', () => {
  const apps = [];
  for (let i = 0; i < 20; i++) apps.push({ id: `act${i}`, name: `act${i}`, genre: 'action', downloads: 100 - i });
  const html = run(shelvesCtx({}, apps), 'genreShelves(APP, APP)');
  assert.equal(shelfIds(html, 'action').length, 16);
  assert.match(html, /data-act="see-all" data-see="genre:action"/);
});

test('the count is the recomps of the kind, as the phone counts them, not the games they hold', () => {
  // Three Racing recomps carrying four games each: thin as recomps, so no row, however many tiles.
  const three = [
    { id: 'r1', genre: 'racing', downloads: 30 }, { id: 'r2', genre: 'racing', downloads: 20 }, { id: 'r3', genre: 'racing', downloads: 10 },
  ];
  const twelve = three.flatMap((r, k) => [0, 1, 2, 3].map((i) => ({ id: `${r.id}--g${i}`, genre: 'racing', downloads: 30 - k * 10 - i })));
  const thin = shelvesCtx();
  thin.POOL = three; thin.GAMES = twelve;
  assert.equal(run(thin, 'genreShelves(POOL, GAMES)'), '');
  // Four of them: a row, holding all twelve games.
  const four = shelvesCtx();
  four.POOL = [...three, { id: 'r4', genre: 'racing', downloads: 5 }];
  four.GAMES = [...twelve, ...[0, 1, 2, 3].map((i) => ({ id: `r4--g${i}`, genre: 'racing', downloads: 5 - i }))];
  assert.deepEqual(shelfKeys(run(four, 'genreShelves(POOL, GAMES)')), ['racing']);
  assert.equal(shelfIds(run(four, 'genreShelves(POOL, GAMES)'), 'racing').length, 16);
});

test('the rows are the shelf markup every Home row uses, so they page and scroll the same', () => {
  // layoutShelves measures .shelf[data-shelf] > .viewport > .track and pages by its measured width;
  // a genre row without that structure would not page. Each row here has it.
  const html = run(shelvesCtx(), 'genreShelves(APP, APP)');
  assert.equal((html.match(/<div class="viewport"><div class="track">/g) || []).length, 3);
  assert.equal((html.match(/data-shelf="genre:/g) || []).length, 3);
  // The page counter and arrows come with the shelf, as on every row.
  assert.match(html, /data-act="shelf" data-d="-1"/);
  assert.match(html, /data-act="shelf" data-d="1"/);
});

// seeAll with the real SEE_ALL and FIND_CLEAR: where a row's See all sends the player.
function seeAllCtx() {
  const S = { os: 'windows', settings: { ui: {} }, lib: { sel: null, filter: 'all', sort: 'az', origin: 'n64' }, lq: 'zel', q: 'mario', find: { sort: 'stars', genre: 'rpg', origin: 'ps2', tag: 'x', show: 'inst', easy: false, mp: true, great: true, deckgreat: true, picked: true, hideEnded: true } };
  const went = [];
  const c = vm.createContext({ S, go: (v) => went.push(v), setRuns: () => {}, N_: (s) => s });
  vm.runInContext([block('const SEE_ALL'), line('const FIND_CLEAR'), line('const GENRES'), fn('seeAll')].join('\n'), c);
  return { S, went, see: (k) => run(c, `seeAll(${JSON.stringify(k)})`) };
}

test('the genre rows ride the shared shelf width rules, so a narrow window pages instead of overflowing', () => {
  // The viewport clips the track to the page width and layoutShelves sets --per from the measured
  // width: the shelf CSS every Home row uses. Genre rows add none of their own, so they behave
  // the same at any width as the rows above them.
  const css = fs.readFileSync(path.join(__dirname, '../ui/app.css'), 'utf8');
  assert.match(css, /^\.viewport\{overflow:hidden/m);
  assert.match(css, /^\.track>\.tile\{flex:0 0 calc\(/m);
});

test('See all on a genre row opens Discover with that genre, most popular first', () => {
  const { S, went, see } = seeAllCtx();
  see('genre:sports');
  assert.deepEqual(went, ['discover']);
  assert.equal(S.find.genre, 'sports');
  assert.equal(S.find.sort, 'popular');
  // The row's own filters are cleared; the player's standing choices stay.
  for (const k of ['origin', 'tag', 'show']) assert.equal(S.find[k], '', k);
  for (const k of ['easy', 'mp', 'great', 'deckgreat', 'picked']) assert.equal(S.find[k], false, k);
  assert.equal(S.find.hideEnded, true);
  assert.equal(S.q, '');
});

test('See all on a kind the launcher doesn\'t know goes nowhere', () => {
  const { went, see } = seeAllCtx();
  see('genre:horror');
  assert.deepEqual(went, []);
});

test('the genre rows sit after the player\'s own rows and before Ready to Play', () => {
  const c = vm.createContext({});
  vm.runInContext(line('const HOME_ROWS'), c);
  const rows = run(c, 'HOME_ROWS');
  assert.ok(rows.indexOf('genres') > rows.indexOf('newforyou'), 'after the player\'s rows');
  assert.ok(rows.indexOf('genres') < rows.indexOf('ready'), 'before the curated rows');
});

test('a Home list that doesn\'t know the genre rows still gets them, in their place', () => {
  const c = vm.createContext({});
  vm.runInContext(line('const HOME_ROWS') + '\n' + fn('homePlan'), c);
  const items = ['played', 'favs', 'ready', 'updated', 'follow', 'found', 'trend', 'new', 'easy', 'news'].map((id) => ({ k: 'row', id }));
  const plan = run(c, `homePlan(${JSON.stringify({ v: 1, items, hide: [] })})`).filter((x) => x.k === 'row').map((x) => x.id);
  assert.ok(plan.indexOf('genres') > plan.indexOf('favs'), 'after the named rows before it');
  assert.ok(plan.indexOf('genres') < plan.indexOf('ready'), 'and before Ready to Play');
});

// pageHome with the real genreShelves and the shelf markers of home-recent-continue.test.cjs.
function pageCtx(S = {}, apps = fixture()) {
  const byIdMap = byIdOf(apps);
  const full = Object.assign({ settings: { ui: {} }, library: {}, gameSets: {}, easy: new Set(), slide: 0, os: 'windows', shelf: {} }, S);
  const c = vm.createContext({
    S: full, OS_NAME: { windows: 'Windows' }, window: {},
    esc: (s) => String(s == null ? '' : s), t: (s) => s, N_: (s) => s,
    tf: (s, v) => s.replace(/\{(\w+)\}/g, (m, k) => (k in v ? v[k] : m)),
    byId: (id) => byIdMap.get(id), libApp: (g) => byIdMap.get(g.id),
    visible: () => apps, forOS: () => true, bannerApps: () => null,
    turnkeyFirst: (l) => l, oneEach: (l) => l, uniq: (l) => [...new Set(l)],
    notPC: () => true, byDl: (x, y) => (y.downloads || 0) - (x.downloads || 0), byNew: () => 0,
    withGames: (l) => l, easyTag: () => false, haveAny: () => false,
    foundInFolders: () => [], foundSection: () => '', foundCallout: () => '',
    favs: () => [], follows: () => [], devOf: () => null, recentlyUpdated: () => [],
    trendShelf: () => '', newsSection: () => '', offlineNote: () => '', sponsBand: () => '',
    homeBanner: () => '', homeBox: () => '', homeFacts: () => '',
    downloadingApps: () => [], updatesReadyApps: () => [], platformApps: () => [],
    jumpRecs: () => Object.values(full.library).filter((g) => g.last_played > 0),
    ago: (x) => String(x),
    slider: (f) => `[hero:${f.map((a) => a.id).join(',')}]`,
    shelf: (key, title, list) => (list && list.length ? `[${key}:${title}:${list.map((a) => a.id).join(',')}]` : ''),
  });
  vm.runInContext([
    line('const GENRES'), line('const byDl'), line('const GENRE_ROW_MIN'),
    fn('genreShelves'), fn('pageHome'), line('const HOME_ROWS'), fn('homePlan'), fn('homeLayout'),
  ].join('\n'), c);
  return c;
}

test('Home keeps its banner and rows, with the genre shelves among them', () => {
  const S = { library: { rac0: { id: 'rac0', last_played: 5, played_secs: 600 } } };
  const html = run(pageCtx(S), 'pageHome()');
  // The banner still opens Home, with the most downloaded games that have art.
  assert.match(html, /\[hero:act0,act1,act2,act3,act4,act5\]/);
  // The player's own row still comes first, and the tail rows still come after the genre shelves.
  assert.match(html, /\[played:Jump back in:rac0\]/);
  assert.ok(html.indexOf('[genre:') > html.indexOf('[played:'), 'genre shelves after the player\'s rows');
  assert.ok(html.indexOf('[genre:') < html.indexOf('[new:'), 'genre shelves before Just added');
  // The played kind leads, then the biggest; the thin, genre-less and unknown kinds stay out.
  assert.deepEqual([...html.matchAll(/\[genre:(\w+):/g)].map((m) => m[1]), ['racing', 'action', 'shooter']);
  assert.doesNotMatch(html, /genre:Puzzle|genre:horror/);
  // Just added still lists the whole pool, genres and all.
  assert.match(html, /\[new:Just added:act0/);
});

test('Home without the banner still draws its genre shelves', () => {
  const html = run(pageCtx({ settings: { ui: { hide_hero: true } } }), 'pageHome()');
  assert.doesNotMatch(html, /\[hero:/);
  assert.deepEqual([...html.matchAll(/\[genre:(\w+):/g)].map((m) => m[1]), ['action', 'shooter', 'racing']);
});