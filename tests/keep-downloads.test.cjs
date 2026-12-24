const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8');
const fn = (src, name) => src.match(new RegExp(`^function ${name}\\([^]*?^}`, 'm'))[0];
// Settings' folder lists (pathGroup and what it draws with), as the file has them.
const lists = app.match(/^const plSvg = [^]*?^function pathGroup\([^]*?^}/m)[0];

// A Settings page (Updates and Downloads unless another tab is given), drawn with the given settings.
function updatesPage(settings, setTab = 'updates', libs = []) {
  const c = vm.createContext({
    S: {
      os: 'windows', settings, libs, library: {}, owned: {}, roms: [],
      ids: { usage: 'usage-id', stats: 'stats-id' }, setTab, view: 'settings',
    },
    // The fork gates accounts/cloud/sharing/achievements behind get_state's "server" (net.rs).
    // These tests run with a server present; server-off hiding is in server-off.test.cjs.
    serverOn: () => true,
    t: (s) => s, N_: (s) => s, tc: (s) => s, esc: String, MI: {},
    tf: (s, values) => s.replace(/\{(\w+)\}/g, (_, k) => values[k]),
    LANGS: [['en', 'English']], systemLang: () => 'en',
    SET_SECTIONS: [['updates', 'Updates'], ['library', 'Games and folders']], SET_ICONS: {}, DL_LIMITS: [0],
    okMark: () => '', portableRow: () => '', geRow: () => '', networkGroup: () => '', selfUpdatesGroup: () => '',
    backdrop: () => '', bar: () => '', region: (s) => s, pageHead: (s) => s,
    homePinned: () => false, ownedGames: () => [], bgMode: () => '', langName: () => 'English',
    svg: () => '', hints: () => '', HEART: '', setClock: () => {},
    autoInstall: () => false, autoUpdateAll: () => false,
    // What the Games and folders tab draws besides its libraries.
    tn: (n, one, many) => (n === 1 ? one : many.replace('{n}', n)), fmtB: String, folderCounts: () => '', sharedLibraryNote: () => '', fbIcon: () => '', INFO_I: '', dlssGroup: () => '', steamSyncGroup: () => '',
  });
  c.window = c;
  c.clockRow = () => ''; c.hideNameItem = () => ''; c.monitorPicked = () => ''; c.monitorName = () => ''; c.launchboxRow = () => '';
  const presets = app.match(/^const DL_LIMIT_PRESETS = .*$/m)[0];
  vm.runInContext(`${lists}\n${presets}\n${fn(app, 'dlLimitPreset')}\n${fn(app, 'dlPresetKbps')}\n${fn(app, 'dlSlots')}\n${fn(app, 'pageSettings')}`, c);
  return c.pageSettings();
}

// The download-limit presets (Smart/Balanced/Low/Custom) over the one KB/s setting.
function presetsContext() {
  const c = vm.createContext({});
  const presets = app.match(/^const DL_LIMIT_PRESETS = .*$/m)[0];
  vm.runInContext(`${presets}\nglobalThis.DL_LIMIT_PRESETS = DL_LIMIT_PRESETS;\n${fn(app, 'dlLimitPreset')}\n${fn(app, 'dlPresetKbps')}`, c);
  return c;
}

test('a preset name maps to its KB/s, and Custom has none of its own', () => {
  const c = presetsContext();
  assert.equal(c.dlPresetKbps('smart'), 0);
  assert.equal(c.dlPresetKbps('low'), 512);
  assert.equal(c.dlPresetKbps('balanced'), 5120);
  assert.equal(c.dlPresetKbps('custom'), null);
  assert.equal(c.dlPresetKbps('nonsense'), null);
});

test('a stored KB/s names its preset, and anything else is Custom', () => {
  const c = presetsContext();
  assert.equal(c.dlLimitPreset(0), 'smart');
  assert.equal(c.dlLimitPreset(512), 'low');
  assert.equal(c.dlLimitPreset(5120), 'balanced');
  assert.equal(c.dlLimitPreset(999), 'custom');
  assert.equal(c.dlLimitPreset(undefined), 'smart');
  assert.equal(c.dlLimitPreset(-5), 'smart');
});

test('the preset values sit inside the core KB/s bounds', () => {
  const c = presetsContext();
  for (const [, kbps] of c.DL_LIMIT_PRESETS) {
    assert.ok(kbps === 0 || (kbps >= 10 && kbps <= 100000), `${kbps} out of bounds`);
  }
});

test('Settings shows the preset of the stored limit selected, with the custom field beside it', () => {
  assert.match(updatesPage({ ui: { dl_limit_kbps: 5120 } }), /<option value="balanced" selected>Balanced<\/option>/);
  assert.match(updatesPage({ ui: { dl_limit_kbps: 5120 } }), /data-act="dl-limit-kbps" placeholder="0" value="5120"/);
  assert.match(updatesPage({}), /<option value="smart" selected>Smart<\/option>/);
  assert.match(updatesPage({ ui: { dl_limit_kbps: 999 } }), /<option value="custom" selected>Custom<\/option>/);
});

test('the limit row says it applies to the next download or resume', () => {
  assert.match(updatesPage({}), /Applies to the next download or resume\./);
});

test('Settings shows Simultaneous Downloads with the stored count selected, 1 by default', () => {
  assert.match(updatesPage({}), /Simultaneous Downloads.*?<option value="1" selected>1<\/option>/s);
  assert.match(updatesPage({ ui: { dl_simultaneous: 3 } }), /Simultaneous Downloads.*?<option value="3" selected>3<\/option>/s);
  assert.match(updatesPage({ ui: { dl_simultaneous: 99 } }), /Simultaneous Downloads.*?<option value="4" selected>4<\/option>/s);
  assert.match(updatesPage({ ui: { dl_simultaneous: 0 } }), /Simultaneous Downloads.*?<option value="1" selected>1<\/option>/s);
});

// The Simultaneous Downloads change handler, as written: it persists the clamped count like
// dl_limit_kbps and tells the core's queue, whose pump applies the new count and starts a
// waiting download straight away when it is raised.
function simultaneousChange(value) {
  const line = app.match(/^ {2}if \(el\.matches\('\[data-act="dl-simultaneous"\]'\)\) \{ .* \}$/m)[0].replace(/^ {2}if \(el\.matches\('\[data-act="dl-simultaneous"\]'\)\) \{ /, '').replace(/ \}$/, '');
  const saved = [];
  let pumped = 0;
  const c = vm.createContext({
    el: { matches: () => true, value },
    saveUi: (patch) => { saved.push(patch); return Promise.resolve(); },
    dlBuildsNotify: () => { pumped += 1; },
  });
  vm.runInContext(`${fn(app, 'dlSlots')}\n(function () { ${line} })();`, c);
  return Promise.resolve().then(() => ({ saved, pumped }));
}

test('changing Simultaneous Downloads persists the clamped count and tells the core queue', async () => {
  for (const [value, stored] of [['3', 3], ['99', 4], ['0', 1]]) {
    const r = await simultaneousChange(value);
    assert.deepEqual(JSON.parse(JSON.stringify(r.saved)), [{ dl_simultaneous: stored }]);
    assert.equal(r.pumped, 1);
  }
});

test('with Keep downloaded files on, Open goes to the library\'s .downloads folder', () => {
  const html = updatesPage({ keep_downloads: true, library_dir: 'C:\\Recomp Library' });
  assert.match(html, /data-act="folder" data-path="C:\\Recomp Library\\\.downloads"/);
});

test('a Linux or Mac library gets its .downloads folder with a forward slash', () => {
  const html = updatesPage({ keep_downloads: true, library_dir: '/home/me/Games/Recomp Library/' });
  assert.match(html, /data-path="\/home\/me\/Games\/Recomp Library\/\.downloads"/);
});

test('with Keep downloaded files off, there is no Open for kept downloads', () => {
  const html = updatesPage({ keep_downloads: false, library_dir: 'C:\\Recomp Library' });
  assert.doesNotMatch(html, /\.downloads"/);
});

test('with Keep downloaded files on, every library has Kept Downloads for its own folder', () => {
  const libs = [{ path: '/home/me/Games', default: true, games: 1 }, { path: '/mnt/big/Games', games: 2 }];
  const html = updatesPage({ keep_downloads: true, library_dir: '/home/me/Games' }, 'library', libs);
  assert.match(html, /data-path="\/home\/me\/Games\/\.downloads" aria-label="Kept Downloads"/);
  assert.match(html, /data-path="\/mnt\/big\/Games\/\.downloads" aria-label="Kept Downloads"/);
});

test('with Keep downloaded files off, the libraries have no Kept Downloads', () => {
  const libs = [{ path: '/mnt/big/Games', default: true, games: 2 }];
  const html = updatesPage({ keep_downloads: false, library_dir: '/mnt/big/Games' }, 'library', libs);
  assert.doesNotMatch(html, /Kept Downloads/);
});
