// The extended first-run wizard (firstrun.js), loaded whole in a vm the way the launcher loads
// it: the real steps, handlers and saves, with the core (invoke) and the other files stubbed at
// their edges. Detection answers come from fixtures shaped like the backend contract; a missing
// or failing command must degrade to an honest unavailable step, never to invented data.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../ui/firstrun.js'), 'utf8');

class El {
  constructor() {
    this._h = {}; this._qs = {}; this._html = ''; this.attrs = {}; this.dataset = {};
    this.value = ''; this.checked = false; this.disabled = false;
    this.classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
  }
  set innerHTML(v) { this._html = v; }
  get innerHTML() { return this._html; }
  querySelector(sel) { return this._qs[sel] || (this._qs[sel] = new El()); }
  querySelectorAll() { return []; }
  setAttribute(k, v) { this.attrs[k] = v; }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  addEventListener(type, fn) { this._h[type] = fn; }
  focus() {}
  remove() { this.removed = true; }
  closest() { return this; }
  matches() { return false; }
}

const STORAGE = [
  { key: 'library', path: '/games/lib', exists: true, is_dir: true, writable: true, free_bytes: 2000, total_bytes: 4000 },
  { key: 'downloads', path: '/home/me/Downloads', exists: true, is_dir: true, writable: true, free_bytes: null, total_bytes: null },
  { key: 'temp', path: '/tmp', exists: true, is_dir: true, writable: false, free_bytes: null, total_bytes: null },
  { key: 'cache', path: '/gone/cache', exists: false, is_dir: false, writable: false, free_bytes: null, total_bytes: null },
];
const SOURCES = {
  apps: [
    { id: 'hydra', name: 'Hydra', found: true, config_paths: ['~/.config/hydra'], sources: [
      { name: 'Hydra Main', url: 'https://hydra.example/list.json', format: 'json', compatible: true, entries: 12, note: null },
      { name: 'Broken One', url: 'https://broken.example/list.json', format: 'json', compatible: true, entries: 3, note: null },
      { name: 'Old Format', url: null, format: 'xml', compatible: false, entries: null, note: 'XML lists are not read.' },
    ] },
    { id: 'ascendara', name: 'Ascendara', found: true, config_paths: [], sources: [
      { name: 'Ascendara Picks', url: 'https://asc.example/picks.json', format: 'json', compatible: true, entries: 7, note: null },
    ] },
  ],
};
const RUNTIME = {
  os: 'linux',
  steam: { found: true, paths: ['~/.steam'] },
  proton: { found: true, versions: [{ name: 'Proton 9', path: '/steam/proton9', source: 'steam' }] },
  wine: { found: false, versions: [], prefixes: [] },
  recommendations: [{ id: 'wine', status: 'missing', detail: 'Wine is not on PATH.' }],
};

// A fresh world per test: fresh vm, fresh settings, the wizard opened at the wanted step.
function world(opts = {}) {
  const classes = new Set();
  const appended = [];
  const calls = { invoke: [], saves: [], addSource: [], pick: [], painted: [], toasts: [], login: [], limits: 0, lang: [] };
  const timers = [];
  const slowAdds = [];
  const S = {
    os: opts.os || 'linux', deck: false, steam: true, canStartAtLogin: !!opts.canStartAtLogin,
    libs: [], sources: [],
    settings: Object.assign(
      { library_dir: '/games/lib', rom_dirs: [], check_updates: true, notify: false, ui: {} },
      opts.settings || {}),
    account: { signedIn: false },
  };
  if (opts.step) S.settings.ui.oob_step = opts.step;
  let pickResult = opts.pickResult !== undefined ? opts.pickResult : '/picked/folder';
  const detect = Object.assign({ storage: STORAGE, sources: SOURCES, runtime: RUNTIME }, opts.detect || {});
  const failUrls = new Set(opts.failUrls || []);
  const invoke = async (cmd, args) => {
    calls.invoke.push(cmd);
    if (cmd === 'save_settings') { calls.saves.push(JSON.parse(JSON.stringify(args.settings))); return null; }
    if (cmd === 'setup_storage_info') { if (detect.storage === 'error') throw new Error('no command'); return detect.storage; }
    if (cmd === 'setup_sources_detect') { if (detect.sources === 'error') throw new Error('no command'); return detect.sources; }
    if (cmd === 'setup_runtime_detect') { if (detect.runtime === 'error') throw new Error('no command'); return detect.runtime; }
    if (cmd === 'libraries') return [];
    if (cmd === 'emulator_folders') return [];
    if (cmd === 'saves_set_root') return { custom: !!args.path, path: args.path };
    if (cmd === 'open_url') return null;
    return null;
  };
  const ctx = vm.createContext({
    S, invoke, URL,
    // The fork gates accounts, the cloud and sharing behind get_state's "server" (net.rs). These
    // wizard tests run with a server present, so the sharing rows and account/cloud steps behave
    // as they always did; server-off hiding is covered in server-off.test.cjs.
    serverOn: () => true,
    document: {
      body: {
        classList: { add: (n) => classes.add(n), remove: (n) => classes.delete(n), contains: (n) => classes.has(n) },
        append: (el) => appended.push(el),
      },
      createElement: () => new El(),
      activeElement: null,
    },
    window: { __TAURI__: { window: { getCurrentWindow: () => ({ setFullscreen() {}, minimize() {}, toggleMaximize() {}, close() {} }) } } },
    t: (s) => s, N_: (s) => s,
    tf: (s, v) => s.replace(/\{(\w+)\}/g, (m, k) => (v && k in v ? v[k] : m)),
    tn: (n, one, many) => (n === 1 ? one : many.replace('{n}', n)),
    esc: (x) => (x == null ? '' : String(x)),
    LANGS: [['en', 'English (US)'], ['fr', 'Français']],
    systemLang: () => 'en',
    loadLang: async (c) => { calls.lang.push(c); },
    tDom: () => {}, render: () => {},
    ownedGames: () => [], index: () => ({ titles: new Map() }), byId: () => null, pic: () => '',
    sharedLibraryNote: () => '', fmtB: (n) => String(n), uniq: (a) => [...new Set(a)],
    pickFile: async (o) => { calls.pick.push(o); return pickResult; },
    fail: (e) => calls.toasts.push('fail:' + String(e && e.message || e)),
    toast: (m) => calls.toasts.push(m),
    paintTheme: () => calls.painted.push(JSON.parse(JSON.stringify(S.settings.ui || {}))),
    tc: (k) => k.split('|')[0],
    DL_LIMITS: [0, 1, 5, 10],
    sendLimits: () => { calls.limits++; },
    startAtLoginNote: () => 'Starts at login.',
    startAtLogin: async (on) => { calls.login.push(on); S.settings.start_at_login = on; return on; },
    copyText: async () => true,
    addSourceByUrl: async (url) => {
      calls.addSource.push(url);
      // A slow source stays in flight until the test resolves it, so the import
      // progress can be read between one source and the next.
      if (opts.slowAddSource) await new Promise((resolve) => slowAdds.push({ url, resolve }));
      if (failUrls.has(url)) throw new Error('fetch failed');
      S.settings.ui.sources = [...(S.settings.ui.sources || []), url];
      S.sources = [...(S.sources || []), { url }];
    },
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
  });
  ctx.window.__TAURI__ = ctx.window.__TAURI__;
  vm.runInContext(source, ctx);
  const el = () => appended[0];
  const html = () => el().querySelector('.oob-stage').innerHTML + el().querySelector('.oob-foot').innerHTML;
  const step = () => (html().match(/data-step="([^"]+)"/) || [])[1];
  const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };
  const click = async (o, extra = {}) => {
    const btn = {
      dataset: Object.assign({ o }, extra.data || {}), disabled: false,
      attrs: { 'aria-checked': extra.checked || 'false' },
      getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
      setAttribute(k, v) { this.attrs[k] = v; },
      closest() { return this; },
    };
    await el()._h.click({ target: btn, preventDefault() {} });
    await flush();
    return btn;
  };
  const change = async (o, value, extra = {}) => {
    await el()._h.change({ target: { dataset: Object.assign({ o }, extra.data || {}), value, checked: !!extra.checked } });
    await flush();
  };
  const input = async (o, value) => {
    await el()._h.input({ target: { dataset: { o }, value } });
    await flush();
  };
  return {
    ctx, S, calls, timers, classes, slowAdds, step, html, flush, click, change, input,
    setPick: (p) => { pickResult = p; },
    open: async () => { ctx.window.firstRun(); await flush(); },
    count: (cmd) => calls.invoke.filter((c) => c === cmd).length,
  };
}

test('navigation moves forward and back through the steps', async () => {
  const w = world();
  await w.open();
  assert.equal(w.step(), 'lang');
  await w.click('next');
  assert.equal(w.step(), 'welcome');
  await w.click('back');
  assert.equal(w.step(), 'lang');
});

test('welcome holds how-you-play, and the next screen is games', async () => {
  const w = world();
  await w.open();
  await w.click('next');
  assert.equal(w.step(), 'welcome');
  assert.match(w.html(), /How will you play\?/);
  assert.match(w.html(), /data-o="play" data-v="tv"/);
  await w.click('next');
  assert.equal(w.step(), 'games');
});

test('the reached step is saved, and a reopened wizard resumes there', async () => {
  const w = world({ step: 'sources' });
  await w.open();
  assert.equal(w.step(), 'sources');
  await w.click('back');
  assert.equal(w.step(), 'appearance');
  const last = w.calls.saves[w.calls.saves.length - 1];
  assert.equal(last.ui.oob_step, 'appearance');
});

test('appearance writes the Settings ui keys and paints at once', async () => {
  const w = world({ step: 'appearance' });
  await w.open();
  await w.click('theme', { data: { k: 'light' } });
  assert.equal(w.S.settings.ui.theme, 'light');
  assert.equal(w.calls.painted[w.calls.painted.length - 1].theme, 'light');
  await w.input('accent', '#112233');
  // A preview only: painted, not yet saved.
  assert.equal(w.calls.painted[w.calls.painted.length - 1].accent, '#112233');
  assert.equal(w.calls.saves.some((s) => s.ui.accent === '#112233'), false);
  await w.change('accent', '#112233');
  assert.equal(w.calls.saves.some((s) => s.ui.accent === '#112233'), true);
  await w.click('radius', { data: { k: '4' } });
  assert.equal(w.S.settings.ui.radius, 4);
  assert.equal(w.calls.painted[w.calls.painted.length - 1].radius, 4);
});

test('appearance, preferences and data share one screen', async () => {
  const w = world({ step: 'appearance' });
  await w.open();
  assert.match(w.html(), /data-o="theme"/);
  assert.match(w.html(), /data-o="dl-limit"/);
  assert.match(w.html(), /data-k="share_usage"/);
  assert.match(w.html(), /data-k="share_stats"/);
  await w.click('next');
  assert.equal(w.step(), 'sources');
});

test('preferences write the same keys Settings writes', async () => {
  // A wizard saved on the old choices screen resumes on the merged appearance screen.
  const w = world({ step: 'choices', canStartAtLogin: true });
  await w.open();
  assert.equal(w.step(), 'appearance');
  await w.click('sw', { data: { k: 'notify' } });
  assert.equal(w.S.settings.notify, true);
  await w.change('pref-lang', 'fr');
  assert.deepEqual(w.calls.lang, ['fr']);
  assert.equal(w.S.settings.ui.lang, 'fr');
  await w.change('dl-limit', '5');
  assert.equal(w.S.settings.ui.dl_limit, 5);
  assert.equal(w.calls.limits, 1);
  await w.click('sw', { data: { k: 'start_at_login' } });
  assert.deepEqual(w.calls.login, [true]);
  assert.equal(w.S.settings.start_at_login, true);
});

test('storage shows the reported folders, the library picker saves, defaults go back', async () => {
  const w = world({ step: 'library' });
  await w.open();
  const html = w.html();
  assert.match(html, /Downloads/);
  assert.match(html, /Temporary/);
  assert.match(html, /Not found/);
  assert.match(html, /2000 of 4000 free/);
  w.setPick('/new/library');
  await w.click('lib');
  assert.equal(w.S.settings.library_dir, '/new/library');
  w.setPick('/new/downloads');
  await w.click('storage-pick', { data: { k: 'downloads' } });
  assert.equal(w.S.settings.ui.storage_dirs.downloads, '/new/downloads');
  await w.click('storage-defaults');
  assert.equal(w.S.settings.library_dir, '/games/lib');
  assert.equal(Object.keys(w.S.settings.ui.storage_dirs).length, 0);
});

test('storage without a backend answer still offers the library and goes on', async () => {
  const w = world({ step: 'library', detect: { storage: 'error' } });
  await w.open();
  assert.match(w.html(), /Storage info isn't available right now\./);
  assert.match(w.html(), /data-o="lib"/);
  await w.click('next');
  assert.equal(w.step(), 'appearance');
});

test('import calls the existing add-by-url for ticked sources only', async () => {
  const w = world({ step: 'sources' });
  await w.open();
  await w.change('src-check', '', { checked: true, data: { srcurl: 'https://hydra.example/list.json' } });
  await w.change('src-check', '', { checked: true, data: { srcurl: 'https://asc.example/picks.json' } });
  await w.click('src-import');
  assert.deepEqual(w.calls.addSource, ['https://hydra.example/list.json', 'https://asc.example/picks.json']);
  assert.match(w.html(), /2 sources imported/);
});

test('a ticked source checkbox carries its url as data-srcurl, never as an external link', async () => {
  const w = world({ step: 'sources' });
  await w.open();
  assert.match(w.html(), /data-o="src-check" data-srcurl="https:\/\/hydra\.example\/list\.json"/, 'the checkbox carries the source url as data-srcurl');
  assert.doesNotMatch(w.html(), /data-o="src-check" data-url=/, 'the checkbox is not an external link');
  assert.doesNotMatch(w.html(), /data-url=/, 'no element on the sources step is an external link');
  await w.change('src-check', '', { checked: true, data: { srcurl: 'https://hydra.example/list.json' } });
  // Ticking only selects: no external link opened, nothing imported yet.
  assert.equal(w.count('open_url'), 0);
  assert.deepEqual(w.calls.addSource, []);
  await w.click('src-import');
  assert.deepEqual(w.calls.addSource, ['https://hydra.example/list.json']);
  assert.equal(w.count('open_url'), 0);
});

test('the global external-link handler excludes form controls and first-run controls', () => {
  const app = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8');
  assert.match(app, /closest\('\[data-url\]:not\(\[data-act\]\):not\(input\):not\(select\):not\(textarea\):not\(\[data-o\]\)'\)/, 'form controls and first-run controls are not external links');
});

test('importing shows a modal progress window that advances source by source', async () => {
  const w = world({ step: 'sources', slowAddSource: true });
  await w.open();
  await w.change('src-check', '', { checked: true, data: { srcurl: 'https://hydra.example/list.json' } });
  await w.change('src-check', '', { checked: true, data: { srcurl: 'https://broken.example/list.json' } });
  const importing = w.click('src-import');
  await w.flush();
  assert.match(w.html(), /class="oob-modal"/);
  assert.match(w.html(), /role="progressbar"[^>]*aria-valuemax="2" aria-valuenow="0"/);
  assert.match(w.html(), /0 of 2 · 0%/);
  assert.equal(w.calls.addSource.length, 1);
  w.slowAdds[0].resolve();
  await w.flush();
  assert.match(w.html(), /aria-valuenow="1"/);
  assert.match(w.html(), /1 of 2 · 50%/);
  assert.equal(w.slowAdds.length, 2);
  w.slowAdds[1].resolve();
  await importing;
  assert.doesNotMatch(w.html(), /oob-modal/);
  assert.deepEqual(w.calls.addSource, ['https://hydra.example/list.json', 'https://broken.example/list.json']);
  assert.match(w.html(), /2 sources imported/);
  assert.equal(w.count('open_url'), 0);
});

test('importing with nothing ticked calls nothing', async () => {
  const w = world({ step: 'sources' });
  await w.open();
  await w.click('src-import');
  assert.deepEqual(w.calls.addSource, []);
});

test('one failed source does not stop the others, and the summary says so', async () => {
  const w = world({ step: 'sources', failUrls: ['https://hydra.example/list.json'] });
  await w.open();
  await w.change('src-check', '', { checked: true, data: { srcurl: 'https://hydra.example/list.json' } });
  await w.change('src-check', '', { checked: true, data: { srcurl: 'https://broken.example/list.json' } });
  await w.click('src-import');
  assert.deepEqual(w.calls.addSource, ['https://hydra.example/list.json', 'https://broken.example/list.json']);
  assert.match(w.html(), /1 source imported/);
  assert.match(w.html(), /1 source failed/);
});

test('no detected sources is a clear empty step that continues without importing', async () => {
  const w = world({ step: 'sources', detect: { sources: { apps: [{ id: 'hydra', name: 'Hydra', found: false, config_paths: [], sources: [] }] } } });
  await w.open();
  assert.match(w.html(), /No sources were found on this PC\./);
  await w.click('next');
  assert.equal(w.step(), 'done');
  assert.deepEqual(w.calls.addSource, []);
});

test('sources detection failing leaves the step passable, with a check again', async () => {
  const w = world({ step: 'sources', detect: { sources: 'error' } });
  await w.open();
  assert.match(w.html(), /Source detection isn't available right now\./);
  await w.click('src-recheck');
  assert.equal(w.count('setup_sources_detect'), 2);
  await w.click('next');
  assert.equal(w.step(), 'done');
});

test('the review shows the environment summary read back from detection', async () => {
  const w = world({ step: 'done' });
  await w.open();
  assert.match(w.html(), /Steam: OK · Proton: OK · Wine: Not found/);
  assert.doesNotMatch(w.html(), /data-o="open-steam"/);
  assert.doesNotMatch(w.html(), /sudo (apt|dnf|pacman)/);
});

test('runtime detection failing leaves the review finishable', async () => {
  const w = world({ step: 'done', detect: { runtime: 'error' } });
  await w.open();
  assert.match(w.html(), /Gaming Environment/);
  assert.match(w.html(), /Not available\./);
  await w.click('finish');
  assert.equal(w.calls.saves.filter((s) => s.setup_done === true).length, 1);
});

test('on Windows the review environment line offers no Proton or Wine install', async () => {
  const w = world({ step: 'done', os: 'windows', detect: { runtime: Object.assign({}, RUNTIME, { os: 'windows' }) } });
  await w.open();
  assert.doesNotMatch(w.html(), /sudo (apt|dnf|pacman)/);
  assert.doesNotMatch(w.html(), /data-o="open-steam"/);
  assert.doesNotMatch(w.html(), /data-o="sw" data-k="proton"/);
});

test('the review reads back the choices made, jumps to their steps, and finishes once', async () => {
  const w = world({
    step: 'appearance',
    settings: { ui: { lang: 'fr' } },
  });
  await w.open();
  await w.click('theme', { data: { k: 'light' } });
  await w.change('accent', '#112233');
  await w.change('dl-limit', '5'); // preferences live on the same merged screen
  await w.click('next'); // sources
  await w.change('src-check', '', { checked: true, data: { srcurl: 'https://hydra.example/list.json' } });
  await w.click('src-import');
  await w.click('next'); // done, the review (runtime detection loads there)
  assert.equal(w.step(), 'done');
  const html = w.html();
  assert.match(html, /\/games\/lib/);
  assert.match(html, /#112233/);
  assert.match(html, /Français/);
  assert.match(html, /1 source imported/);
  assert.match(html, /Steam: OK/);
  // Back to a step from the review, then forward to the review again.
  await w.click('goto', { data: { k: 'appearance' } });
  assert.equal(w.step(), 'appearance');
  for (let i = 0; i < 2; i++) await w.click('next'); // sources, then done
  assert.equal(w.step(), 'done');
  await w.click('finish');
  await w.click('finish');
  const done = w.calls.saves.filter((s) => s.setup_done === true);
  assert.equal(done.length, 1);
  assert.equal(done[0].ui.oob_step, '');
  w.timers.forEach((fn) => fn());
  assert.equal(w.classes.has('first-run'), false);
});
