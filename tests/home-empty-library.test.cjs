// Home with an empty Library: the banner, the archive fiche and the discovery rows come from
// the catalog already loaded, so a new player sees what there is to discover at once. The
// selections under test are the real functions from ui/app.js and ui/games.js; the leaves they
// lean on (byId over the fixture, forOS always true, no multi-game packs) are plain stand-ins.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const app = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8');
const games = fs.readFileSync(path.join(__dirname, '../ui/games.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '../ui/app.css'), 'utf8');

function fn(name, src = app) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, name);
  return src.slice(start, src.indexOf('\n}', start) + 2);
}
function line(start, src = app) {
  const i = src.indexOf(start);
  assert.ok(i >= 0, start);
  return src.slice(i, src.indexOf('\n', i));
}

// Five live recomps (two PC-free heroes among them, one PC-origin), one Coming Soon Android
// one that no count may include: totals 5 recomps, 3 with Android, 3 consoles (n64, ps2, switch).
const APPS = [
  { id: 'a1', name: 'Alpha', downloads: 300, released: '2026-01-01', origin: 'n64', systems: ['windows', 'linux', 'android'], hero: '/a.jpg', cover: '/a.jpg' },
  { id: 'a2', name: 'Beta', downloads: 900, released: '2026-03-01', origin: 'ps2', assets: { android: {}, linux: {} }, hero: '/b.jpg', cover: '/b.jpg' },
  { id: 'a3', name: 'Gamma', downloads: 5000, released: '2026-02-01', origin: 'pc', systems: ['windows'], hero: '/g.jpg', cover: '/g.jpg' },
  { id: 'a4', name: 'Delta', downloads: 100, released: '2025-12-01', origin: 'n64', systems: ['linux'], hero: '/d.jpg', cover: '/d.jpg' },
  { id: 'a5', name: 'Epsilon', downloads: 50, released: '2026-04-01', origin: 'switch', systems: ['android'], hero: '/e.jpg', cover: '/e.jpg' },
  { id: 'a6', name: 'Soon', soon: true, downloads: 9999, released: '2026-05-01', origin: 'ps5', systems: ['android'], hero: '/s.jpg', cover: '/s.jpg' },
];

function ctx(apps, extra = {}) {
  const byIdMap = new Map(apps.map((a) => [a.id, a]));
  const S = Object.assign({
    settings: { ui: {} }, library: {}, updates: {}, jobs: {}, paused: {}, easy: new Set(),
    cat: { origins: [{ id: 'n64', name: 'Nintendo 64' }, { id: 'ps2', name: 'PlayStation 2' }, { id: 'switch', name: 'Switch' }] },
    os: 'linux', builds: {}, slide: 0, shelf: {}, trend: null,
  }, extra.S || {});
  const c = vm.createContext({
    S, OS_NAME: { windows: 'Windows', linux: 'Linux', macos: 'Mac', android: 'Android' },
    esc: (s) => String(s == null ? '' : s), t: (s) => s,
    tf: (s, v) => s.replace(/\{(\w+)\}/g, (m, k) => (k in v ? v[k] : m)),
    fmtNum: (n) => String(n),
    byId: (id) => byIdMap.get(id), libApp: (g) => byIdMap.get(g.id),
    visible: () => apps, forOS: () => true, bannerApps: () => null,
    withGames: (list) => list, verGroup: () => null, index: () => ({ titles: new Map(), devs: new Map() }),
    easyTag: () => false, haveAny: () => false, foundInFolders: () => [], favs: () => [], follows: () => [],
    devOf: () => null, jumpRecs: () => Object.values(S.library),
    offlineNote: () => '', foundSection: () => '', foundCallout: () => '[callout]', newsSection: () => '',
    sponsBand: () => '', homeBanner: () => '', homeBox: () => '', genreShelves: () => '',
    slider: (feats) => `[hero:${feats.map((a) => a.id).join(',')}]`,
    shelf: (key, title, list) => (list && list.length ? `[${key}:${title}:${list.map((a) => a.id).join(',')}]` : ''),
    bannerKick: () => ({ kind: '', label: '', fact: '' }),
    ago: (x) => String(x), date: (x) => String(x),
  });
  vm.runInContext([
    line('const isPC'), line('const notPC'), line('const byDl'), line('const byNew'), line('const fmtN'),
    line('const recompCount ='), line('const recompsIn =', games), line('const hasAndroid'), line('const runsOn'),
    line('const uniq = (a)'), line('const turnkeyFirst'), line('const originName'),
    line('const wasUpdated ='),
    fn('oneEach'), fn('recentlyUpdated'), fn('trendList'), fn('trendShelf'),
    line('const libInstalls =', games), fn('updatesReadyApps'), fn('homeFacts'), fn('downloadingApps'), fn('platformApps'), fn('pageHome'), fn('slideKick'),
    line('const HOME_ROWS'), fn('homePlan'), fn('homeLayout'),
  ].join('\n'), c);
  return c;
}
const run = (c, code) => vm.runInContext(code, c);

test('the fiche counts the loaded catalog: recomps, Android ones, consoles', () => {
  const c = ctx(APPS);
  const html = run(c, 'homeFacts(visible())');
  assert.match(html, /class="home-facts"/);
  assert.match(html, /<b>5<\/b><span>Recomps<\/span>/);
  assert.match(html, /<b>3<\/b><span>Android<\/span>/);
  assert.match(html, /<b>3<\/b><span>Consoles<\/span>/);
  // Nothing installed and no update waiting: those cells stay out.
  assert.doesNotMatch(html, /Installed|Update ready/);
});

test('the counts are calculated, not hard-coded: a smaller catalog reads smaller', () => {
  const c = ctx(APPS.slice(0, 2));
  const html = run(c, 'homeFacts(visible())');
  assert.match(html, /<b>2<\/b><span>Recomps<\/span>/);
  assert.match(html, /<b>2<\/b><span>Android<\/span>/);
  assert.match(html, /<b>2<\/b><span>Consoles<\/span>/);
  assert.doesNotMatch(html, /<b>5<\/b>/);
});

test('with an empty Library the banner, fiche, Tendances and Nouveautés are all there', () => {
  const c = ctx(APPS);
  const html = run(c, 'pageHome()');
  // Hero first: the website picked nothing, so Home's own most-downloaded picks with art lead.
  assert.match(html, /^<div class="page home">\s*\[hero:a2,a1,a4,a5,a3\]/);
  // The fiche right under it.
  assert.match(html, /\[hero:[^\]]*\]\s*<section class="home-facts"/);
  // No weekly chart came in: Tendances falls back to Popular right now, by downloads, PC origin out.
  assert.match(html, /\[popular:Popular right now:a2,a1,a4,a5\]/);
  // Nouveautés: newest release first.
  assert.match(html, /\[new:Just added:a5,a2,a3,a1,a4\]/);
  // Library rows have nothing to show.
  for (const k of ['played', 'favs', 'ready', 'easy', 'follow', 'updready', 'downloading']) assert.doesNotMatch(html, new RegExp(`\\[${k}:`), k);
});

test('the Popular on Linux row is there with an empty Library, most downloaded Linux build first', () => {
  const html = run(ctx(APPS), 'pageHome()');
  // a2 has its Linux build in assets, a1 and a4 in systems; the Coming Soon one stays out.
  assert.match(html, /\[platform:Popular on Linux:a2,a1,a4\]/);
});

test('the platform row names the platform this app runs on', () => {
  const html = run(ctx(APPS, { S: { os: 'windows' } }), 'pageHome()');
  // a3 and a1 have Windows builds; a2 and a4 do not.
  assert.match(html, /\[platform:Popular on Windows:a3,a1\]/);
});

test('with no build for this platform, the platform row is simply absent', () => {
  const none = APPS.map((a) => ({
    ...a,
    systems: (a.systems || []).filter((k) => k !== 'linux'),
    assets: a.assets ? { android: a.assets.android } : a.assets,
  }));
  const html = run(ctx(none), 'pageHome()');
  assert.doesNotMatch(html, /\[platform:/);
  assert.doesNotMatch(html, /Popular on Linux/);
});

test('updates-ready and downloading rows appear only with their data, and the fiche counts them', () => {
  const c = ctx(APPS, { S: { library: { a1: { id: 'a1', last_played: 5 } }, updates: { a1: 'v2' }, jobs: { a4: { phase: 'download' } } } });
  const html = run(c, 'pageHome()');
  assert.match(html, /\[played:Jump back in:a1\]/);
  assert.match(html, /\[updready:Update ready:a1\]/);
  assert.match(html, /\[downloading:Downloading:a4\]/);
  const facts = run(c, 'homeFacts(visible())');
  assert.match(facts, /<b>1<\/b><span>Installed<\/span>/);
  assert.match(facts, /<b>1<\/b><span>Update ready<\/span>/);
});

test('a paused download counts as downloading', () => {
  const c = ctx(APPS, { S: { paused: { a5: { phase: 'paused' } } } });
  assert.match(run(c, 'pageHome()'), /\[downloading:Downloading:a5\]/);
});

test('a catalog of only PC recomps still gets a hero: its most downloaded', () => {
  const pcs = [
    { id: 'p1', name: 'Pc One', downloads: 10, released: '2026-01-01', origin: 'pc', systems: ['windows'], hero: '/p1.jpg' },
    { id: 'p2', name: 'Pc Two', downloads: 99, released: '2026-01-02', origin: 'pc', systems: ['windows'], hero: '/p2.jpg' },
  ];
  const html = run(ctx(pcs), 'pageHome()');
  assert.match(html, /\[hero:p2,p1\]/);
});

test('a slide says how many downloads it has, beside its console', () => {
  const c = ctx(APPS);
  c.__a = APPS[0];
  const html = run(c, 'slideKick(__a)');
  assert.match(html, /Popular right now/);
  assert.match(html, /300 downloads/);
  assert.match(html, /Nintendo 64/);
});

test('the fiche is an archive card: signal segment on top, tabular figures', () => {
  assert.match(css, /\.home-facts\{[^}]*border:1px solid var\(--line2\)/);
  assert.match(css, /\.home-facts::before\{[^}]*width:72px;height:3px;background:var\(--cyan\)/);
  assert.match(css, /\.hf b\{[^}]*font-variant-numeric:tabular-nums/);
  assert.match(css, /\.hf span\{[^}]*text-transform:uppercase/);
  assert.match(css, /\.sl-kind\{[^}]*text-transform:uppercase/);
});
