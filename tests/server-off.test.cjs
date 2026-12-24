// RecompDeck is a fork and runs no server of its own yet: get_state() answers "server": false, and
// the window hides every surface that would talk to the original project's servers (net.rs) —
// accounts, cloud saves, usage sharing, achievements, profiles, reviews, reports and the inbox.
// These tests load the real UI code in a vm, stub the core, and assert the surfaces are absent
// while server is false (and, where it's cheap to run, that they come back when it is true).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'ui', f), 'utf8');
const app = read('app.js'), account = read('account.js'), achievements = read('achievements.js');
const more = read('more.js'), beta = read('beta.js'), tv = read('tv.js'), firstrun = read('firstrun.js');
// A function out of a source file, by name.
const fn = (src, name) => src.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^}`, 'm'))[0];
const line = (src, re) => src.match(new RegExp(`^const ${re} = .*$`, 'm'))[0];
const same = (x) => x;
const esc = (x) => String(x ?? '');
// Arrays made inside a vm are a different realm, so assert/strict's deepEqual won't take them:
// compare them as plain host data.
const plain = (x) => JSON.parse(JSON.stringify(x));

// ---------- the flag itself: read from get_state, and the one answer ----------
function stateContext(server) {
  const S = { library: {}, jobs: {}, settings: { ui: {} }, removedPlayHistory: {} };
  const c = vm.createContext({
    S,
    invoke: async () => ({ server, settings: {}, jobs: [], library: {}, running: [], missing: [], home: {}, setupJobs: {} }),
    setClock: () => {}, applyEasySkip: () => {}, loadGameSets: async () => {}, expandLib: () => {}, byId: () => null,
    updateFailedModal: () => {}, libraryUnreadNotice: () => {},
    document: { body: { classList: { toggle: () => {} } } },
    setTimeout: () => {}, Date,
  });
  vm.runInContext(fn(app, 'refreshState'), c);
  return { c, S };
}

test('refreshState reads get_state\'s "server" into S.server', async () => {
  const off = stateContext(false);
  await off.c.refreshState();
  assert.equal(off.S.server, false);
  const on = stateContext(true);
  await on.c.refreshState();
  assert.equal(on.S.server, true);
});

test('serverOn() is true only when S.server is true', () => {
  const c = vm.createContext({ S: { server: false } });
  vm.runInContext(`${line(app, 'serverOn')}\nglobalThis.on = serverOn;`, c);
  assert.equal(c.on(), false);
  c.S.server = true;
  assert.equal(c.on(), true);
  c.S.server = undefined; // not read yet: treated as no server, so nothing fails
  assert.equal(c.on(), false);
});

// ---------- Settings: the nav, the sharing switches, and Make Achievements ----------
// pageSettings drawn from the real file, with a server on or off and the wanted section open.
function settingsHtml(server, setTab) {
  const c = vm.createContext({
    serverOn: () => server,
    S: {
      os: 'macos', arch: 'x64', version: '1.0.0', settings: { ui: {}, library_dir: '/lib' },
      libs: [], library: {}, owned: {}, roms: [], pc: null, setTab, view: 'settings',
      idsAsked: true, canStartAtLogin: false, setQ: '',
    },
    t: (s) => s, N_: (s) => s, tc: (s) => s, esc: String,
    tf: (s, v) => s.replace(/\{(\w+)\}/g, (_, k) => (v && k in v ? v[k] : '{' + k + '}')),
    tn: (n, one, many) => (n === 1 ? one : many.replace('{n}', n)),
    LANGS: [['en', 'English (US)']], systemLang: () => 'en',
    SET_ICONS: {}, DL_LIMITS: [0], OS_NAME: { macos: 'Mac' }, SEARCH: '',
    okMark: () => '', portableRow: () => '', geRow: () => '', networkGroup: () => '', selfUpdatesGroup: () => '',
    backdrop: () => '', bar: () => '', region: (s) => s, pageHead: (s) => s,
    homePinned: () => false, ownedGames: () => [], bgMode: () => '', langName: () => 'English',
    svg: () => '', hints: () => '', HEART: '', setClock: () => {},
    autoInstall: () => false, autoUpdateAll: () => false,
    fmtB: String, folderCounts: () => '', sharedLibraryNote: () => '', fbIcon: () => '', INFO_I: '', dlssGroup: () => '', steamSyncGroup: () => '',
    devAllowed: () => false, clockSelect: () => '', clockRow: () => '', hideNameItem: () => '', monitorPicked: () => '', monitorName: () => '', launchboxRow: () => '',
    startAtLoginNote: () => '', discordUrl: () => '', starBanner: () => '', verName: String, SITE: 'https://site.example', SUPPORT: 'https://support.example', DISCORD: '',
    sponsAccountOff: () => true, invoke: async () => ({}), pathGroup: () => '',
  });
  c.window = c;
  vm.runInContext([app.match(/^const SET_SECTIONS = .*;$/m)[0], fn(app, 'pageSettings'), 'this.pageSettings = pageSettings;'].join('\n'), c);
  return c.pageSettings();
}

test('Settings hides Account, Reviews and Report a Problem with no server', () => {
  const html = settingsHtml(false, 'about');
  for (const k of ['account', 'reviews', 'report']) assert.ok(!html.includes(`data-k="${k}"`), k);
});

test('Settings lists Account, Reviews and Report a Problem again with a server', () => {
  const html = settingsHtml(true, 'about');
  for (const k of ['account', 'reviews', 'report']) assert.ok(html.includes(`data-k="${k}"`), k);
});

test('Settings hides the sharing switches, the IDs and "What\'s sent" with no server', () => {
  const html = settingsHtml(false, 'general');
  for (const k of ['share_usage', 'share_stats']) assert.ok(!html.includes(`data-k="${k}"`), k);
  assert.ok(!html.includes('data-act="copy-ids"'), 'no Your IDs row');
  assert.ok(!html.includes('recompstore.com/privacy'), 'no link to the original project\'s privacy page');
});

test('Settings shows the sharing switches and "What\'s sent" with a server', () => {
  const html = settingsHtml(true, 'general');
  assert.ok(html.includes('data-k="share_usage"'));
  assert.ok(html.includes('data-k="share_stats"'));
  assert.ok(html.includes('data-act="copy-ids"'));
  assert.ok(html.includes('recompstore.com/privacy'));
});

test('About hides Make Achievements (a dead link to the site) with no server', () => {
  const off = settingsHtml(false, 'about');
  assert.ok(!off.includes('Make Achievements'), 'no row');
  assert.ok(!off.includes('On recomplauncher.com'), 'no dead link');
  const on = settingsHtml(true, 'about');
  assert.ok(on.includes('Make Achievements'));
  assert.ok(on.includes('https://site.example/achievements/make'));
});

// ---------- Manage tab, save badges, the Saves page, the cloud question, the want count ----------
test('the Manage tab has no Cloud saves switch with no server', () => {
  const cloudOnSrc = app.match(/^const cloudOn = .*$/m)[0];
  const rows = (server, signedIn) => {
    const run = new Function('S', 't', 'esc', 'serverOn', `${cloudOnSrc}; ${fn(app, 'manageFileRows')}; return manageFileRows;`);
    return run({ account: { signedIn }, settings: { ui: {} } }, same, same, () => server)('g', { path: '/g', repo: 'a/b', tag: 'v1' }).join('');
  };
  assert.doesNotMatch(rows(false, true), /data-act="saves-cloud"/, 'signed in, but no server');
  assert.doesNotMatch(rows(true, false), /data-act="saves-cloud"/, 'a server, but signed out');
  assert.match(rows(true, true), /data-act="saves-cloud"/, 'signed in with a server');
});

test('the save badge above Play is empty with no server', () => {
  const c = vm.createContext({ serverOn: () => false, S: { library: { g: {} } } });
  vm.runInContext(fn(account, 'saveBadge') + '\nglobalThis.badge = saveBadge;', c);
  assert.equal(c.badge({ id: 'g' }), '');
});

test('the save status is null with no server (no status card, no TV status item)', () => {
  // saveBadgeFor's gate is the first thing it does, so it answers null before touching the game.
  const c = vm.createContext({ serverOn: () => false, S: { library: { g: {} } }, parentId: (x) => x, saveIdOf: (x) => x });
  vm.runInContext(fn(account, 'saveBadgeFor') + '\nglobalThis.for = saveBadgeFor;', c);
  assert.equal(c['for']('g'), null);
});

test('the Saves page has no cloud card with no server', () => {
  const c = vm.createContext({
    serverOn: () => false,
    S: { savesAll: { games: [] }, library: {}, account: { signedIn: true }, running: new Set() },
    byId: () => null, pic: () => '', thumbOf: (u) => u, fmtB: (b) => String(b || ''), tn: (n, o, m) => (n === 1 ? o : m.replace('{n}', n)),
    ago: () => 'today', whenText: () => 'now', blocks: () => '', rootCard: () => '', noSavesLine: () => '',
    CLOUD_ICON: '<i class="cloud-ico"></i>', CARD_ICON: '<i class="card-ico"></i>', esc: String,
    t: (s) => s, tf: (s, v) => s.replace(/\{(\w+)\}/g, (_, k) => (v && k in v ? v[k] : k)),
  });
  c.window = c;
  vm.runInContext(fn(account, 'pageSaves') + '\nglobalThis.page = pageSaves;', c);
  const html = c.page();
  assert.ok(!html.includes('Cloud saves'), 'no cloud card heading');
  assert.ok(!html.includes('Sign in to keep your saves'), 'no sign-in cloud card');
  assert.ok(!html.includes('mc cloud'), 'no cloud card element');
});

test('the Saves page shows the cloud card with a server', () => {
  const c = vm.createContext({
    serverOn: () => true,
    S: { savesAll: { games: [] }, library: {}, account: { signedIn: false }, running: new Set() },
    byId: () => null, pic: () => '', thumbOf: (u) => u, fmtB: (b) => String(b || ''), tn: (n, o, m) => (n === 1 ? o : m.replace('{n}', n)),
    ago: () => 'today', whenText: () => 'now', blocks: () => '', rootCard: () => '', noSavesLine: () => '',
    CLOUD_ICON: '<i class="cloud-ico"></i>', CARD_ICON: '<i class="card-ico"></i>', esc: String,
    t: (s) => s, tf: (s, v) => s.replace(/\{(\w+)\}/g, (_, k) => (v && k in v ? v[k] : k)),
  });
  c.window = c;
  vm.runInContext(fn(account, 'pageSaves') + '\nglobalThis.page = pageSaves;', c);
  assert.match(c.page(), /Cloud saves/);
});

test('the cloud question is never asked with no server', async () => {
  const calls = [];
  const between = (src, from, to) => src.slice(src.indexOf(from), src.indexOf(to));
  const askSrc = between(account, 'async function askCloudAll(', 'window.askCloudAll = askCloudAll;');
  const S = { settings: { ui: {}, setup_done: true }, account: { signedIn: true }, view: 'home' };
  const ask = vm.runInNewContext(askSrc + '\naskCloudAll', {
    S, cloudAsked: false, serverOn: () => false,
    document: { body: { classList: { contains: () => false } } },
    noModal: async () => {}, pickCloudAll: async () => { calls.push('asked'); return true; },
    setCloudAll: async (v) => { calls.push(['set', v]); }, toast() {}, t: String, render() {},
  });
  await ask();
  assert.deepEqual(calls, [], 'nothing asked, nothing set');
});

test('no want count is asked or shown with no server', async () => {
  const asked = [];
  const part = app.match(/^const WANT = \{\};[^]*?^const wantTag = [^\n]*/m)[0];
  const S = { view: 'discover' };
  const invoke = async (cmd, args) => { asked.push(cmd); return 3412; };
  const run = new Function('invoke', 'S', 'refreshGame', 'window', 'document', 'esc', 'tf', 'fmtNum', 'serverOn', `${part}; return { WANT, wantCount, wantTag, loadWant };`);
  const api = run(invoke, S, () => {}, {}, { body: { classList: { contains: () => false } } }, same, (s) => s, (n) => String(n), () => false);
  assert.equal(api.wantCount('leonida'), 0);
  await api.loadWant('leonida');
  assert.deepEqual(asked, [], 'want_count was never asked');
});

// ---------- Achievements and profiles ----------
test('the game page has no Achievements tab with no server', () => {
  // achTabs is a one-line window.* assignment: run it with a server off and on.
  const src = achievements.match(/^ {2}window\.achTabs = .*$\n?/m)[0];
  const run = (server, allowed) => {
    const c = vm.createContext({ serverOn: () => server, A: { allowed }, S: { library: {} }, byId: (id) => (id === 'g' ? { id: 'g' } : null), t: (s) => s, window: {} });
    vm.runInContext(src + '\nglobalThis.tabs = window.achTabs;', c);
    return c.tabs('g');
  };
  assert.deepEqual(plain(run(false, true)), [], 'no tab with no server, even when allowed');
  assert.deepEqual(plain(run(true, false)), [], 'no tab without access');
  assert.deepEqual(plain(run(true, true)), [['ach', 'Achievements', '']], 'the tab with a server and access');
});

test('the Achievements page is empty with no server', () => {
  const c = vm.createContext({ serverOn: () => false, window: {}, A: {} });
  vm.runInContext(achievements.match(/^ {2}window\.achPage = \(\) => \{[^]*?\n {2}\};/m)[0] + '\nglobalThis.page = window.achPage;', c);
  assert.equal(c.page(), '');
});

test('the stats strip has no Achievements box with no server', () => {
  // achStrip's gate is its first line, so it answers null before asking the core.
  const c = vm.createContext({ serverOn: () => false, A: { allowed: true, games: {} }, window: {} });
  vm.runInContext(achievements.match(/^ {2}window\.achStrip = \(id\) => \{[^]*?\n {2}\};/m)[0] + '\nglobalThis.strip = window.achStrip;', c);
  assert.equal(c.strip('g'), null);
});

test('a player profile is not opened with no server', () => {
  const c = vm.createContext({ serverOn: () => false, window: {}, go: () => {}, loadOther: () => {}, isMine: () => false, A: {} });
  vm.runInContext(achievements.match(/^ {2}window\.openPlayer = \(name\) => \{[^]*?\n {2}\};/m)[0] + '\nglobalThis.open = window.openPlayer;', c);
  let went = false;
  c.go = () => { went = true; };
  c.open('someone');
  assert.equal(went, false, 'went nowhere');
});

// ---------- game menu, crash window, Troubleshoot, Beta ----------
test('the game menu has no "Report to RecompDeck" with no server', () => {
  const ctxFor = (server) => {
    const c = vm.createContext({
      serverOn: () => server,
      S: { library: { g1: { id: 'g1', name: 'g1', tag: 'v1' } }, settings: { ui: {} }, updates: {}, setup: {}, view: 'library', arg: null },
      t: (x) => x, esc, parentId: (x) => x, byId: () => null, status: () => 'installed', startWithItem: () => [],
      pins: () => [], isSaved: () => false, isHidden: () => false, projectItem: () => [], newPrepOpts: () => [],
      canSetUpAgain: () => false, hasOwnPlaytime: () => false, favs: () => [], window: {}, followLink: () => '',
      devReportItem: () => [], USER_STATUSES: ['playing'], userStatusLabel: (v) => v, gameStatusOf: () => 'none',
    });
    vm.runInContext([app.match(/^const USER_STATUSES = .*$/m)[0], fn(app, 'gameMenu'), 'this.menu = gameMenu;'].join('\n'), c);
    return c.menu('g1');
  };
  const acts = (menu) => JSON.stringify(menu, (k, v) => (v && typeof v === 'object' ? v : v));
  assert.ok(!acts(ctxFor(false)).includes('"report"'), 'no report entry with no server');
  assert.ok(acts(ctxFor(true)).includes('"report"'), 'the report entry with a server');
});

test('the crash window and Troubleshoot leave out the server report with no server', () => {
  // Both send the log to the original project's servers (net.rs), so both are gated behind serverOn().
  assert.match(app, /noReports\(a\) \|\| !ours \|\| !serverOn\(\) \? '' : `<button type="button" class="btn[^`]*data-x="send">/);
  assert.match(app, /noReports\(byId\(id\)\) \|\| !serverOn\(\) \? '' : `<button type="button" class="btn main" data-x="send">/);
});

test('Beta leaves out its Report a Problem row with no server', () => {
  assert.match(beta, /serverOn\(\) \? group\(t\('Send feedback'\), row\(t\('Report a Problem'\)/);
});

// ---------- reviews ----------
test('the launcher never asks how a game ran with no server', async () => {
  const asked = [];
  const c = vm.createContext({
    serverOn: () => false, S: { library: { g: { tag: 'v1' } }, settings: { ui: {} }, account: { signedIn: true } },
    invoke: async (cmd) => { asked.push(cmd); return {}; }, reviewAskOn: () => true, reviewedAlready: () => false,
    signedIn: () => true, window: {}, document: { body: { classList: { contains: () => false } } }, setTimeout: () => {},
  });
  vm.runInContext(fn(more, 'askRun') + '\nglobalThis.ask = askRun;', c);
  await c.ask('g', 1200, false);
  assert.deepEqual(asked, [], 'report_preview / run_report were never asked');
});

// ---------- the inbox ----------
test('the "Get it on my PC" inbox is ignored with no server', async () => {
  const asked = [];
  // The inbox listener is registered with T.event.listen('inbox', ...); run its body directly.
  const body = more.match(/T\.event\.listen\('inbox', (async \(\{ payload \}\) => \{[^]*?\n\})\);/m)[1];
  const c = vm.createContext({
    serverOn: () => false, S: { library: {}, jobs: {} }, byId: () => null, status: () => 'get',
    invoke: async (cmd) => { asked.push(cmd); }, toast: () => {}, startInstall: () => {}, tf: (s) => s, t: (s) => s,
  });
  vm.runInContext(`globalThis.listen = ${body};`, c);
  await c.listen({ payload: { items: [{ id: 'x', game: 'g', name: 'G' }] } });
  assert.deepEqual(asked, [], 'inbox_done was never called');
});

// ---------- first run ----------
test('first run has no account or cloud step with no server, even signed in', () => {
  const stepsArray = firstrun.match(/^  const STEPS = .*$/m)[0];
  const stepsLine = firstrun.match(/^  const steps = .*$/m)[0];
  const steps = (server, signedIn) => new Function('S', 'serverOn', `${stepsArray}\n${stepsLine}\nreturn steps();`)({ account: { signedIn } }, () => server);
  assert.doesNotMatch(steps(false, true).join(','), /account|cloud/, 'no account/cloud step with no server');
  assert.match(steps(true, true).join(','), /account/);
  assert.match(steps(true, true).join(','), /cloud/);
});

test('the first-run appearance screen has no sharing switches or privacy link with no server', () => {
  // The whole "Help Improve RecompDeck?" block — the two switches, the "What's sent" link to the
  // original project's privacy page and the note — is one serverOn() gate, so with no server none
  // of it shows and there's no dead link to the site.
  const gate = firstrun.match(/\$\{serverOn\(\) \? `<h2 class="oob-sub">\$\{esc\(t\('Help Improve RecompDeck\?'\)\)[^]*?<\/p>` : ''\}/);
  assert.ok(gate, 'the sharing block is one serverOn() gate');
  assert.ok(gate[0].includes('share_usage') && gate[0].includes('share_stats') && gate[0].includes('data-o="what"'));
  // The privacy link is drawn only inside that gate (once in the whole file).
  assert.equal(firstrun.split('data-o="what"').length - 1, 1);
});

// ---------- Big Picture (tv.js) ----------
test('Big Picture has no Achievements tab with no server', () => {
  const tabsLine = tv.match(/^ {2}const TABS = .*$/m)[0];
  const tvTabsBlock = tv.match(/^ {2}const tvTabs = \(\) => \{[^]*?\n {2}\};/m)[0];
  const run = (server) => {
    const c = vm.createContext({ S: { settings: { ui: {} } }, serverOn: () => server, N_: (s) => s });
    vm.runInContext(`${tabsLine}\n${tvTabsBlock}\nglobalThis.tabs = tvTabs;`, c);
    return c.tabs().map(([k]) => k);
  };
  assert.ok(!run(false).includes('achievements'), 'no Achievements tab with no server');
  assert.ok(run(true).includes('achievements'), 'the tab with a server');
  assert.ok(run(false).includes('settings') && run(false).includes('home'), 'the rest of the tabs stay');
});

test('Big Picture hides the server surfaces in Settings, the game sheet, Saves and Coming Soon', () => {
  // Settings > Account and Ask After Playing are gated behind serverOn().
  assert.match(tv, /\$\{serverOn\(\) && S\.account && S\.account\.signedIn\n {12}\? `\$\{head\(t\('Account'\)\)\}/);
  assert.match(tv, /\$\{serverOn\(\) \? \(\(\) => \{ const on = window\.reviewAskOn/);
  // The game sheet's cloud-saves switch and the Saves page's "In the cloud" tag are gated too.
  assert.match(tv, /\.\.\.\(serverOn\(\) && S\.account && S\.account\.signedIn \? \[\{ label: cloudOn\(g\)/);
  assert.match(tv, /\$\{serverOn\(\) && x\.cloudOn === true \? ' · ' \+ esc\(t\('In the cloud'\)\) : ''\}/);
  // Coming Soon's Request a Recomp chip (recomp_request) is gated, as on the desktop.
  assert.match(tv, /const req = serverOn\(\) \? `<div class="tv-rowview chips">/);
  assert.match(tv, /data-tvact="recomp-req"/);
});

test('Big Picture never asks about sharing with no server', () => {
  assert.match(tv, /window\.tvAskData = \(\) => \{\n {4}\/\/[^\n]*\n[^\n]*\n {4}if \(!serverOn\(\)\) return true;/);
});

// ---------- the phone layout (phone.js) ----------
// The phone (Android) draws its own Settings, Saves, game page, account page and Big Picture mode,
// so it gates its own copies of these surfaces. It reaches app.js's serverOn the same way it
// reaches S and the rest: a later classic script sees app.js's top-level const, the one answer.
const phone = read('phone.js');
// A function out of phone.js (inside its own IIFE, so indented), by name.
const phoneFn = (name) => phone.match(new RegExp(`^ {2}(?:async )?function ${name}\\([^]*?^ {2}\\}`, 'm'))[0];
const tf = (s, v) => s.replace(/\{(\w+)\}/g, (_, k) => (v && k in v ? v[k] : '{' + k + '}'));
const tn = (n, one, many) => (n === 1 ? one : many.replace('{n}', n));

// The surfaces whose gate is the function's first line: they answer before touching anything
// else, so they run with nothing but the flag.
const firstLineGates = {
  accountHTML: "if (!serverOn()) return '';",
  achHTML: "if (!serverOn()) return '';",
  achBox: "if (!serverOn()) return '';",
  bpAch: "if (!serverOn()) return '';",
  myRevsSheet: 'if (!serverOn()) return;',
  reportSheet: 'if (!serverOn()) return;',
  reviewSheet: 'if (!serverOn()) return;',
  reportPlayerSheet: 'if (!serverOn()) return;',
  revLoad: 'if (!serverOn()) return;',
  cloudLoad: 'if (!serverOn()) return;',
};

test('every phone server surface is gated with the one serverOn() answer', () => {
  for (const [name, gate] of Object.entries(firstLineGates)) assert.ok(phoneFn(name).includes(gate), name);
});

test('the phone\'s account, achievements, reviews and report sheets are empty with no server', () => {
  const run = (name, ...args) => {
    const c = vm.createContext({ serverOn: () => false });
    vm.runInContext(phoneFn(name) + `\nglobalThis.run = ${name};`, c);
    return c.run(...args);
  };
  assert.equal(run('accountHTML'), '');
  assert.equal(run('achHTML'), '');
  assert.equal(run('achBox', { id: 'g' }), '');
  assert.equal(run('bpAch'), '');
  assert.equal(run('myRevsSheet'), undefined);
  assert.equal(run('reportSheet'), undefined);
  assert.equal(run('reviewSheet', {}), undefined);
  assert.equal(run('reportPlayerSheet', 'someone'), undefined);
});

test('the phone\'s account page comes back with a server', () => {
  const c = vm.createContext({
    serverOn: () => true, S: { account: {}, library: {} },
    subHead: (a, b) => a + (b || ''), ic: () => '', esc: String, t: (s) => s,
  });
  vm.runInContext(phoneFn('accountHTML') + '\nglobalThis.page = accountHTML;', c);
  assert.match(c.page(), /RecompStore Account/);
});

// Settings, drawn from the real file with a server on or off (as pageSettings above is for the PC).
function phoneSettings(server, signedIn) {
  const c = vm.createContext({
    serverOn: () => server,
    S: { account: signedIn ? { signedIn: true, user: { username: 'p' } } : {}, library: {}, settings: { ui: {} }, version: '1.0', os: 'android' },
    appOf: (x) => x, sizeOf: () => '1 GB', parseSize: () => 1000, fmtB: (b) => String(b || ''),
    t: (s) => s, esc: String, tc: (s) => s, tf, tn, ic: () => '', img: (u) => u,
    sw: (k, on) => `<i data-sw="${k}" aria-checked="${on}"></i>`, seg: () => '',
    LANGS: [['en', 'English']], ui: () => ({}),
    pref: { tabs: () => ['home', 'settings'], labels: () => true, haptics: () => true, theme: () => 'dark', size: () => 'm', bpStyle: () => 'phone', bpSize: () => 'm', padMode: () => 'ask', bold: () => false, solid: () => false, still: () => false, contrast: () => false, lite: () => false },
    TABS: { home: 'Home', settings: 'Settings', ach: 'Achievements' }, TABS_FIXED: ['home', 'settings'],
    SIZE_LABELS: ['90%', '100%', '110%'], SIZE_KEYS: ['s', 'm', 'l'], THEMES: ['dark'], PAD_MODES: ['ask'],
    PC_DISCOVERY: false, pcOn: () => false, updatesList: () => [], copiesLine: () => '',
    conColor: () => '#000', engine: () => 'engine', liteLine: () => '', window: {},
  });
  vm.runInContext(phoneFn('viewSettings') + '\nglobalThis.page = viewSettings;', c);
  return c.page();
}

test('phone Settings hides the sharing switches, Report a Problem, Reviews and the site link with no server', () => {
  const html = phoneSettings(false, true);
  for (const s of ['Share Usage and Diagnostics', 'Share Anonymous Usage Stats', 'data-sw="usage"', 'data-sw="stats"',
    'Report a Problem', 'data-act="report"', 'Your Reviews', 'data-act="my-revs"', 'Ask After Playing',
    'recomplauncher.com', 'data-act="site"', 'data-key="rev"', 'Signed in. Your saved games follow you.', '<b>Achievements</b>']) {
    assert.ok(!html.includes(s), s);
  }
  // Copy Logs only reads the phone's own log: it stays.
  assert.ok(html.includes('Copy Logs'));
});

test('phone Settings shows them again with a server', () => {
  const html = phoneSettings(true, true);
  for (const s of ['Share Usage and Diagnostics', 'Share Anonymous Usage Stats', 'data-sw="usage"', 'data-sw="stats"',
    'Report a Problem', 'data-act="report"', 'Your Reviews', 'data-act="my-revs"', 'Ask After Playing',
    'recomplauncher.com', 'data-act="site"', 'data-key="rev"', 'Signed in. Your saved games follow you.', '<b>Achievements</b>']) {
    assert.ok(html.includes(s), s);
  }
});

// Big Picture's Settings, drawn the same way.
function bpSettingsHtml(server, signedIn) {
  const c = vm.createContext({
    serverOn: () => server,
    S: { account: signedIn ? { signedIn: true, user: { username: 'p' } } : {}, library: {}, settings: { ui: {} }, version: '1.0', os: 'android' },
    t: (s) => s, esc: String, tf, tn, ic: () => '',
    sw: (k, on) => `<i data-sw="${k}" aria-checked="${on}"></i>`,
    ui: () => ({}),
    pref: { bpStyle: () => 'phone', bpSize: () => 'm', padMode: () => 'ask', bold: () => false, contrast: () => false, solid: () => false, still: () => false, lite: () => false, haptics: () => true },
    GLYPHS: [['auto', 'Auto']], LANGS: [['en', 'English']], updatesList: () => [],
    PAD_NAMES: { ask: 'Ask', bp: 'Controller', phone: 'Phone' }, liteLine: () => '', window: {},
    SIZE_LABELS: ['90%', '100%', '110%'], SIZE_KEYS: ['s', 'm', 'l'], flowOn: () => false, engine: () => 'engine',
  });
  vm.runInContext(phoneFn('bpSettings') + '\nglobalThis.page = bpSettings;', c);
  return c.page();
}

test('Big Picture on the phone hides the same surfaces with no server', () => {
  const html = bpSettingsHtml(false, true);
  for (const s of ['Share Usage and Diagnostics', 'Share Anonymous Usage Stats', 'data-sw="usage"', 'data-sw="stats"',
    'Report a Problem', 'data-act="report"', 'Your Reviews', 'data-act="my-revs"', 'Ask After Playing',
    'recomplauncher.com', 'data-act="site"', 'sh:rev', 'sh:help', 'Signed in as p', 'data-act="account-site"']) {
    assert.ok(!html.includes(s), s);
  }
  const on = bpSettingsHtml(true, true);
  for (const s of ['Share Usage and Diagnostics', 'Share Anonymous Usage Stats', 'Report a Problem',
    'Your Reviews', 'Ask After Playing', 'recomplauncher.com', 'sh:rev', 'sh:help', 'Signed in as p']) {
    assert.ok(on.includes(s), s);
  }
});

test('the phone\'s avatar button hides with no server, even signed in', () => {
  const run = (server) => {
    const c = vm.createContext({ serverOn: () => server, S: { account: { signedIn: true, user: { username: 'p' } } }, esc: String, t: (s) => s, img: (u) => u, window: {} });
    vm.runInContext(phoneFn('avatarBtn') + '\nglobalThis.btn = avatarBtn;', c);
    return c.btn();
  };
  assert.equal(run(false), '');
  assert.match(run(true), /data-sub="account"/);
});

test('the save badge has no cloud badge with no server, even signed in with a cloud copy', () => {
  const badge = (server, x) => {
    const c = vm.createContext({ serverOn: () => server, S: { account: { signedIn: true } }, esc: String, t: (s) => s, ic: () => '' });
    vm.runInContext(phoneFn('svBadge') + '\nglobalThis.badge = svBadge;', c);
    return c.badge(x);
  };
  assert.match(badge(false, { cloudOn: true }), /Only on This Phone/);
  assert.match(badge(false, { cloudOn: true, pending: true }), /Only on This Phone/);
  assert.match(badge(true, { cloudOn: true }), /In the Cloud/);
  assert.match(badge(true, { cloudOn: true, pending: true }), /Going up/);
});

test('the phone\'s Saves page has no cloud card, switch or list with no server', () => {
  const page = (server, signedIn) => {
    const c = vm.createContext({
      serverOn: () => server,
      S: { savesAll: { games: [] }, library: {}, account: { signedIn }, settings: { ui: {} } },
      appOf: (x) => ({ id: x, name: x }), tn, tf, esc: String, t: (s) => s, fmtB: (b) => String(b || ''), ago: () => 'today',
      ic: () => '', coverBox: () => '', secHead: (a) => a, empty: (i, h) => h,
      savesLoad: () => {}, soon: () => {}, ui: () => ({}), cloudSection: () => 'CLOUDSECTION', savesLine: () => 'saves',
      sw: (k) => `<i data-sw="${k}"></i>`,
    });
    vm.runInContext(phoneFn('viewSaves') + '\nglobalThis.page = viewSaves;', c);
    return c.page(false);
  };
  const off = page(false, true);
  assert.ok(!off.includes('Cloud Saves'), 'no cloud card');
  assert.ok(!off.includes('data-sw="cloudall"'), 'no backup switch');
  assert.ok(!off.includes('CLOUDSECTION'), 'no cloud list');
  const on = page(true, true);
  assert.match(on, /Cloud Saves/);
  assert.match(on, /data-sw="cloudall"/);
  assert.match(on, /CLOUDSECTION/);
  // Signed out with a server: the sign-in card is the original behaviour, back again.
  assert.match(page(true, false), /Sign in to keep your saves in the cloud\./);
  assert.ok(!page(false, false).includes('Sign in to keep your saves'));
});

test('the phone never asks for the cloud list or the reviews with no server, and asks with one', () => {
  const run = (server) => {
    const asked = [];
    const c = vm.createContext({
      serverOn: () => server,
      S: { account: { signedIn: true }, reports: {} },
      CL: { list: null, busy: false, at: 0, moved: false },
      invoke: async (cmd) => { asked.push(cmd); return { games: [] }; },
      loadReports: async (id) => { asked.push('loadReports:' + id); },
      reviewable: () => true, soon: () => {},
    });
    vm.runInContext(phoneFn('cloudLoad') + '\n' + phoneFn('revLoad') + '\nglobalThis.cl = cloudLoad; globalThis.rl = revLoad;', c);
    c.cl(true);
    c.rl({ id: 'g' }, true);
    return asked;
  };
  assert.deepEqual(run(false), [], 'android_cloud_saves and play_reports were never asked');
  assert.deepEqual(run(true), ['android_cloud_saves', 'loadReports:g']);
});

test('first-time setup skips the sharing step with no server', () => {
  const src = phone.match(/^  const FTS = .*$/m)[0] + '\n' + phone.match(/^  const ftsSteps = .*$/m)[0];
  const run = (server) => {
    const c = vm.createContext({ serverOn: () => server });
    vm.runInContext(src + '\nglobalThis.steps = ftsSteps;', c);
    return c.steps();
  };
  assert.ok(!run(false).includes('share'), 'no sharing step with no server');
  assert.ok(run(true).includes('share'), 'the step with a server');
  assert.ok(run(false).includes('hello') && run(false).includes('done'), 'the rest of the steps stay');
});

test('the phone hides the Achievements tab, its picker row and Big Picture\'s tab with no server', () => {
  // The tab list, the Menu Bar picker, Big Picture's tab button and the controller's tab round.
  assert.match(phone, /return list\.filter\(\(k\) => k !== 'ach' \|\| serverOn\(\)\);/);
  assert.match(phone, /\$\{Object\.keys\(TABS\)\.filter\(\(k\) => k !== 'ach' \|\| srv\)\.map\(tabRow\)\.join\(''\)\}/);
  assert.match(phone, /BP_TABS\.map\(\(\[key, name\], i\) => key === 'ach' && !serverOn\(\) \? '' :/);
  assert.match(phone, /const list = BP_TABS\.map\(\(\[k\], i\) => \[k, i\]\)\.filter\(\(\[k\]\) => k !== 'ach' \|\| serverOn\(\)\);/);
  // The unlock listener asks the core for nothing while the fork runs no server of its own.
  assert.match(phone, /if \(!id \|\| !serverOn\(\) \|\| !AT \|\| AT\.A\.games\[id\] === undefined\) return;/);
});

test('the phone\'s game menu, review sections and report sheets leave the server rows out with no server', () => {
  // bpMenuHTML's review rows and the game page's review section are gated where they're drawn.
  assert.match(phone, /if \(serverOn\(\) && lib && reviewable\(a\)\) rows\.push\(row\('pen'/);
  assert.match(phone, /if \(serverOn\(\) && reviewable\(a\) && S\.reports\[a\.id\]/);
  assert.match(phone, /function revSection\(a\) \{\n {4}\/\/[^\n]*\n {4}\/\/[^\n]*\n {4}if \(!serverOn\(\)\) return '';/);
  // The sharing toggles do nothing now (the core refuses the upload): both Settings hide them —
  // the phone layout's switch is sw('usage'…), Big Picture's passes its key to row(…).
  assert.match(phone, /\$\{srv \? srow\(t\('Share Usage and Diagnostics'\)[^\n]*sw\('usage'/);
  assert.match(phone, /\$\{srv \? srow\(t\('Share Anonymous Usage Stats'\)[^\n]*sw\('stats'/);
  assert.match(phone, /\$\{srv \? row\(t\('Share Usage and Diagnostics'\)[^\n]*'usage', !!S\.settings\.share_usage\)/);
  assert.match(phone, /\$\{srv \? row\(t\('Share Anonymous Usage Stats'\)[^\n]*'stats', !!S\.settings\.share_stats\)/);
});