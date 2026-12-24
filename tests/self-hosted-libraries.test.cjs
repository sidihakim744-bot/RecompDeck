// Self-Hosted Libraries: the Settings section, the game page's card and Big Picture's block,
// drawn from the real ui code with the core's answers stubbed (the steps-context / ready-card way).
// The window only draws what library_list / library_scan_all / library_matches say; these tests
// pin what it draws and what it asks the core for.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8');
const tv = fs.readFileSync(path.join(__dirname, '../ui/tv.js'), 'utf8');
const fn = (src, name) => src.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^}`, 'm'))[0];
const objConst = (name) => app.match(new RegExp(`^const ${name} = \\{[^]*?^\\};`, 'm'))[0];
const lineConst = (name) => app.match(new RegExp(`^const ${name} = .*$`, 'm'))[0];
// One case of a switch, as activate()/act() have it, without its label.
const caseLine = (src, name, spaces) => {
  const line = src.match(new RegExp('^' + ' '.repeat(spaces) + `case '${name}': .*$`, 'm'))[0];
  return line.replace(new RegExp(`^ *case '${name}': `), '');
};
// An object const's value, evaluated with N_ as itself (the labels are English keys).
const evalObj = (src, name) => vm.runInContext('(' + src.replace(new RegExp(`^const ${name} = `), '').replace(/;$/, '') + ')', vm.createContext({ N_: (s) => s }));

const ESC = (x) => String(x == null ? '' : x).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const helpers = {
  t: (s) => s,
  tf: (s, v) => s.replace(/\{(\w+)\}/g, (_, k) => (k in v ? v[k] : '{' + k + '}')),
  tn: (n, one, many) => (n === 1 ? one : many.replace('{n}', n)),
  N_: (s) => s,
  esc: ESC,
  // The fork gates accounts/cloud/sharing/achievements behind get_state's "server" (net.rs).
  // These tests run with a server present; server-off hiding is in server-off.test.cjs.
  serverOn: () => true,
};

const LIBS = [
  { id: 'a1', name: 'NAS Games', kind: 'folder', location: '/mnt/nas/Games', enabled: true, added: 0 },
  { id: 'b2', name: 'My Server', kind: 'server', location: 'http://10.0.0.5:8080/index.json', enabled: false, added: 0 },
];
const ENTRY = { library_id: 'a1', library_name: 'NAS Games', kind: 'folder', game: 'Sky.bdz', path: '/mnt/nas/sky.bdz', url: '', size: 10, region: '', console: 'ds', verified_dump: true };

// Settings → Self-Hosted Libraries, drawn by the real pageSettings with the list stubbed in.
function settingsPage(opts = {}) {
  const S = {
    settings: {}, libs: [], library: {}, owned: {}, pc: null, view: 'settings', setTab: 'libraries', setQ: '',
    slibs: opts.libs, slibForm: opts.form || { kind: 'folder', err: '' }, slibScan: opts.scan || null, ...opts.S,
  };
  const calls = [];
  const c = vm.createContext({
    ...helpers, S, ownedGames: () => [], devAllowed: () => false,
    loadSlibs: () => calls.push('loadSlibs'),
  });
  vm.runInContext([app.match(/^const SET_SECTIONS = .*;$/m)[0], objConst('SET_ICONS'), objConst('LIB_KINDS'), objConst('LIB_ERR'), fn(app, 'libErrText'), fn(app, 'librariesSection'), fn(app, 'pageSettings'), 'this.pageSettings = pageSettings;'].join('\n'), c);
  return { html: c.pageSettings(), calls };
}

test('the section is in Settings, with its own nav entry, and the page draws its list', () => {
  const sections = app.match(/^const SET_SECTIONS = (.*);$/m)[1];
  assert.match(sections, /\['bring', N_\('Bring Your Games'\)\], \['libraries', N_\('Self-Hosted Libraries'\)\], \['updates'/);
  const { html } = settingsPage({ libs: LIBS });
  // The nav entry, and the one that's open.
  assert.match(html, /data-act="set-tab" data-k="libraries"[^]*?aria-current="page"[^]*?<span>Self-Hosted Libraries<\/span>/);
  // What the libraries are for, said honestly: read-only, and apart from Download sources.
  assert.match(html, /It never changes your files\. This is separate from Download sources\./);
  // Each library: its name, its kind, where it is, its switch and its two actions.
  assert.match(html, /<b>NAS Games<\/b><span class="path" title="\/mnt\/nas\/Games">\/mnt\/nas\/Games<\/span>/);
  assert.match(html, /<span class="tag">Folder<\/span><button type="button" class="switch" role="switch" aria-checked="true" aria-label="NAS Games" data-act="slib-toggle" data-k="a1"/);
  assert.match(html, /<b>My Server<\/b><span class="path" title="http:\/\/10\.0\.0\.5:8080\/index\.json">/);
  assert.match(html, /<span class="tag">Self-Hosted Server<\/span><button type="button" class="switch" role="switch" aria-checked="false" aria-label="My Server" data-act="slib-toggle" data-k="b2"/);
  assert.match(html, /data-act="slib-rename" data-id="a1" data-name="NAS Games">Rename<\/button>\s*<button type="button" class="btn sm danger" data-act="slib-remove" data-id="a1">Remove<\/button>/);
});

test('the list waits for the core, and points to the form when there are none', () => {
  const loading = settingsPage({ libs: undefined });
  assert.ok(loading.calls.includes('loadSlibs'), 'the list is read once, when the section opens');
  assert.match(loading.html, /<p class="set-empty">Loading…<\/p>/);
  const none = settingsPage({ libs: [] });
  assert.match(none.html, /No libraries yet\. Add a folder, a network share or a self-hosted server below\./);
});

test('the add form offers each kind, and the folder picker only for Folder', () => {
  const folder = settingsPage({ libs: [], form: { kind: 'folder', err: '' } });
  assert.match(folder.html, /data-act="slib-kind"[^]*?<option value="folder" selected>Folder<\/option><option value="share">Network Share<\/option><option value="server">Self-Hosted Server<\/option>/);
  assert.match(folder.html, /data-act="slib-pick">Choose Folder…<\/button>/);
  assert.match(folder.html, /id="slib-loc"[^]*?aria-label="Location"/);
  assert.match(folder.html, /id="slib-name"[^]*?aria-label="Name"/);
  assert.match(folder.html, /data-act="slib-add">Add a Library<\/button>/);
  const share = settingsPage({ libs: [], form: { kind: 'share', err: '' } });
  assert.doesNotMatch(share.html, /data-act="slib-pick"/);
  assert.match(share.html, /placeholder="\\\\server\\share or \/mnt\/nas\/Games"/);
  assert.match(share.html, /A network share: \\\\server\\share on Windows/);
  const server = settingsPage({ libs: [], form: { kind: 'server', err: '' } });
  assert.doesNotMatch(server.html, /data-act="slib-pick"/);
  assert.match(server.html, /inputmode="url" placeholder="http:\/\/192\.168\.1\.100:8080\/index\.json"/);
  assert.match(server.html, /The address of your server&#39;s index\.json/);
});

test('a refused add shows in the form, in the player\'s words', () => {
  const { html } = settingsPage({ libs: [], form: { kind: 'folder', err: 'That library is already added.' } });
  assert.match(html, /<p class="compat-err" role="alert">That library is already added\.<\/p>/);
});

test('the scan line counts what was found, and says when a library could not be read', () => {
  const done = settingsPage({ libs: LIBS, scan: { busy: false, when: 0, entries: [ENTRY, ENTRY, ENTRY] } });
  assert.match(done.html, /<p class="set-note">3 games found\.<\/p>/);
  assert.match(done.html, /data-act="slib-scan">Scan Libraries<\/button>/);
  const busy = settingsPage({ libs: LIBS, scan: { busy: true } });
  assert.match(busy.html, /<button type="button" class="btn sm" disabled data-act="slib-scan">Scanning…<\/button>/);
  const bad = settingsPage({ libs: LIBS, scan: { busy: false, err: 'The server didn\'t answer. Check its address, then scan again.' } });
  assert.match(bad.html, /<p class="compat-err" role="alert">The server didn&#39;t answer\. Check its address, then scan again\.<\/p>/);
});

// The section's actions: the real functions, the core's answers stubbed, what it was asked recorded.
function actionCtx(opts = {}) {
  const calls = [], toasts = [], modals = [];
  const fields = opts.fields || {};
  const S = Object.assign({ slibs: undefined, slibForm: { kind: 'folder', err: '' }, slibScan: null, libMatches: undefined, setup: { sky: 'loading' }, view: 'settings', setTab: 'libraries' }, opts.S);
  const c = vm.createContext({
    ...helpers, S,
    invoke: (cmd, args) => {
      calls.push([cmd, args === undefined ? null : JSON.parse(JSON.stringify(args))]);
      const r = opts.invoke ? opts.invoke(cmd, args) : true;
      return r && typeof r.then === 'function' ? r : Promise.resolve(r);
    },
    toast: (msg, bad) => toasts.push({ msg, bad }),
    fail: (e) => toasts.push({ fail: String(e) }),
    setSection: (k, fade) => calls.push(['setSection', k, fade]),
    loadSetup: (id) => { calls.push(['loadSetup', id]); return Promise.resolve(); },
    modal: (html, onClick, label) => modals.push({ html, onClick, label }),
    $: (sel) => fields[sel] || null,
    pickFile: (o) => { calls.push(['pickFile', o]); return Promise.resolve(opts.picked === undefined ? null : opts.picked); },
    window: {}, document: { body: { classList: { contains: () => false } } }, refreshGame: () => calls.push(['refreshGame']),
  });
  const code = [objConst('LIB_ERR'), lineConst('LIB_LEVEL'), lineConst('LIB_LEVEL_TIP'), lineConst('midShort'),
    fn(app, 'libErrText'), fn(app, 'loadSlibs'), fn(app, 'slibToggle'), fn(app, 'slibRemove'), fn(app, 'slibRename'),
    fn(app, 'slibAdd'), fn(app, 'slibPick'), fn(app, 'slibScan'), fn(app, 'libMatchesFor'), fn(app, 'loadLibMatches'), fn(app, 'libraryCard'), fn(app, 'libUseCopy'),
    'this.card = libraryCard;'].join('\n');
  vm.runInContext(code, c);
  return { c, calls, toasts, modals, fields, S };
}

test('the enabled switch asks the core, then reads the list again', async () => {
  const a = actionCtx({ S: { libMatches: { sky: [] } } });
  await a.c.slibToggle('a1', false);
  assert.deepEqual(a.calls[0], ['library_set_enabled', { id: 'a1', on: false }]);
  assert.ok(a.calls.some(([cmd]) => cmd === 'library_list'), 'the list is read again after the switch');
  assert.equal(a.S.libMatches, undefined, 'what the games offer is read again: the libraries changed');
});

test('Remove asks the core and says the files stay where they are', async () => {
  const a = actionCtx({});
  await a.c.slibRemove('a1');
  assert.deepEqual(a.calls[0], ['library_remove', { id: 'a1' }]);
  assert.equal(a.toasts[0].msg, 'Library removed. Your files stay where they are.');
  assert.ok(a.calls.some(([cmd]) => cmd === 'library_list'));
});

test('Add sends the name, kind and location as typed, trimmed', async () => {
  const a = actionCtx({ invoke: (cmd) => (cmd === 'library_add' ? { id: 'x1', name: 'NAS' } : true), S: { slibScan: { busy: false, entries: [] }, libMatches: { sky: [] } } });
  await a.c.slibAdd('  NAS  ', 'share', '  /mnt/nas  ');
  assert.deepEqual(a.calls[0], ['library_add', { name: 'NAS', kind: 'share', location: '/mnt/nas' }]);
  assert.equal(a.toasts[0].msg, 'Library NAS added.');
  // The form stays on its kind, cleared (field by field: the object is the VM's own).
  assert.equal(a.S.slibForm.kind, 'share');
  assert.equal(a.S.slibForm.err, '');
  assert.equal(a.S.slibScan, null, 'the last scan is no longer about the new list');
  assert.equal(a.S.libMatches, undefined);
});

test('a refused add shows the core\'s code in the player\'s words, and the form stays open', async () => {
  const dup = actionCtx({ invoke: (cmd) => (cmd === 'library_add' ? Promise.reject('lib-duplicate') : true) });
  await dup.c.slibAdd('NAS', 'folder', '/mnt/nas');
  assert.equal(dup.S.slibForm.err, 'That library is already added.');
  assert.deepEqual(dup.S.slibForm.kind, 'folder');
  const name = actionCtx({ invoke: (cmd) => (cmd === 'library_add' ? Promise.reject({ code: 'lib-bad-name' }) : true) });
  await name.c.slibAdd('', 'folder', '/mnt/nas');
  assert.equal(name.S.slibForm.err, 'A library needs a name of 1 to 60 characters.');
});

test('the scan keeps what it found, counts it, and keeps a failure honest', async () => {
  const ok = actionCtx({ invoke: (cmd) => (cmd === 'library_scan_all' ? [ENTRY, ENTRY, ENTRY] : true), S: { libMatches: { sky: [] } } });
  await ok.c.slibScan();
  assert.deepEqual(ok.calls.find(([cmd]) => cmd === 'library_scan_all'), ['library_scan_all', null]);
  assert.equal(ok.S.slibScan.entries.length, 3);
  assert.equal(ok.toasts[0].msg, '3 games found.');
  assert.equal(ok.S.libMatches, undefined, 'the game pages read the matches again after a scan');
  const bad = actionCtx({ invoke: (cmd) => (cmd === 'library_scan_all' ? Promise.reject('lib-server-fetch') : true) });
  await bad.c.slibScan();
  assert.equal(bad.S.slibScan.err, 'The server didn\'t answer. Check its address, then scan again.');
  assert.equal(bad.S.slibScan.entries, undefined);
});

test('Rename opens a small window and sends the new name', async () => {
  const a = actionCtx({ fields: { '#slib-rename': { value: '  Shelf  ' } } });
  a.c.slibRename('a1', 'NAS Games');
  assert.equal(a.modals.length, 1);
  assert.match(a.modals[0].html, /<h2>Rename Library<\/h2>/);
  assert.match(a.modals[0].html, /id="slib-rename"[^]*?value="NAS Games"/);
  assert.match(a.modals[0].html, /Only the name changes; your files stay where they are\./);
  await a.modals[0].onClick({ dataset: { x: 'ok' } }, () => {});
  assert.deepEqual(a.calls[0], ['library_rename', { id: 'a1', name: 'Shelf' }]);
  assert.equal(a.toasts[0].msg, 'Renamed.');
});

test('Choose Folder… fills the location field with the picked folder', async () => {
  const fields = { '#slib-loc': { value: '' } };
  const a = actionCtx({ fields, picked: { path: '/picked/nas' } });
  await a.c.slibPick();
  assert.equal(a.calls[0][0], 'pickFile');
  assert.equal(a.calls[0][1].directory, true);
  assert.equal(a.calls[0][1].title, 'A folder with games you already have');
  assert.equal(fields['#slib-loc'].value, '/picked/nas');
});

// The game page's card: the core's matches for the recomp, drawn as they are.
const MATCHES = {
  sky: [
    { library_id: 'a1', library_name: 'NAS Games', kind: 'folder', game: 'Sky.bdz', path: '/mnt/nas/sky.bdz', url: '', size: 1, region: '', console: 'ds', level: 'verified', verified_dump: true },
    { library_id: 'a1', library_name: 'NAS Games', kind: 'share', game: 'Sky.iso', path: '\\\\UNRAID\\Games\\Sky.iso', url: '', size: 2, region: '', console: 'gc', level: 'manual', verified_dump: false },
    { library_id: 'b2', library_name: 'My Server', kind: 'server', game: 'Sky', path: '', url: 'http://10.0.0.5/sky.zip', size: 3, region: '', console: 'ds', level: 'metadata', verified_dump: false },
  ],
};

function cardHtml(matches, library) {
  const a = actionCtx({ S: { libMatches: matches, library } });
  return a.c.card({ id: 'sky' });
}

test('the card lists each copy: its library, its game, its level and where it is', () => {
  const html = cardHtml(MATCHES, { sky: {} });
  assert.match(html, /<div class="card libmatch"><div class="card-h"><h3>In Your Self-Hosted Libraries<\/h3>/);
  // A folder copy: the verified badge, the path, and Use It carrying the path.
  assert.match(html, /<b>NAS Games · Sky\.bdz<\/b><span class="path" title="\/mnt\/nas\/sky\.bdz">/);
  assert.match(html, /<span class="tag complete" title="Its files check out">Verified<\/span><button type="button" class="btn sm main" data-act="slib-use" data-id="sky" data-path="\/mnt\/nas\/sky\.bdz">Use It<\/button>/);
  // A share copy matched by name only: never called verified.
  assert.match(html, /<b>NAS Games · Sky\.iso<\/b>/);
  assert.match(html, /title="Nothing to check it by: pick its files yourself">Manual<\/span>/);
  assert.ok(html.includes('data-path="\\\\UNRAID\\Games\\Sky.iso"'), 'the UNC path goes through as it is');
  // A server's file: where it is, and no download yet.
  assert.match(html, /<b>My Server · Sky<\/b>/);
  assert.match(html, /<span class="tag" title="The name matches: confirm it">Metadata<\/span><span class="tag quiet">Available on My Server<\/span>/);
  assert.doesNotMatch(html.split('My Server · Sky')[1], /data-act="slib-use"/);
});

test('a game with no library copy has no card, and the matches are asked for once', () => {
  const a = actionCtx({});
  assert.equal(a.c.card({ id: 'sky' }), '');
  assert.ok(a.calls.some(([cmd]) => cmd === 'library_matches'), 'the core is asked when a page needs it');
  assert.equal(cardHtml({ other: MATCHES.sky }, { sky: {} }), '');
  assert.equal(cardHtml({}, { sky: {} }), '');
});

test('not installed, a library copy says Install first and offers nothing to press', () => {
  const html = cardHtml(MATCHES, {});
  assert.match(html, /<button type="button" class="btn sm" disabled>Install First<\/button>/);
  assert.doesNotMatch(html, /data-act="slib-use"/);
});

test('Use It takes the copy the same road as picking the file by hand', async () => {
  const a = actionCtx({});
  const ok = await a.c.libUseCopy('sky', '/mnt/nas/sky.bdz');
  assert.equal(ok, true);
  assert.deepEqual(a.calls[0], ['set_game_copy', { id: 'sky', path: '/mnt/nas/sky.bdz' }]);
  assert.deepEqual(a.calls[1], ['loadSetup', 'sky'], 'its setup is read again with the new copy');
  assert.equal(a.S.setup.sky, undefined);
  assert.equal(a.toasts[0].msg, 'Got it. Press Play.');
  const empty = await a.c.libUseCopy('sky', '');
  assert.equal(empty, false);
  assert.equal(a.calls.filter(([cmd]) => cmd === 'set_game_copy').length, 1, 'no path, no ask');
});

test('a refused copy says why, and sets nothing up', async () => {
  const a = actionCtx({ invoke: (cmd) => (cmd === 'set_game_copy' ? Promise.reject(new Error('gone')) : true) });
  const ok = await a.c.libUseCopy('sky', '/mnt/nas/sky.bdz');
  assert.equal(ok, false);
  assert.deepEqual(a.toasts[0], { msg: 'gone', bad: true });
  assert.equal(a.S.setup.sky, 'loading', 'the setup is left as it was');
});

// The click wiring: each case does what it says with, and asks the function above.
test('the section\'s clicks go to the library functions, with the switch\'s state', async () => {
  const calls = [];
  const c = vm.createContext({
    ...helpers, calls, S: { view: 'game', slibForm: { kind: 'share' } },
    slibToggle: (...a) => calls.push(['slibToggle', a]),
    slibRemove: (...a) => calls.push(['slibRemove', a]),
    slibRename: (...a) => calls.push(['slibRename', a]),
    slibAdd: (...a) => calls.push(['slibAdd', a]),
    slibPick: () => calls.push(['slibPick']),
    slibScan: () => calls.push(['slibScan']),
    libUseCopy: (...a) => { calls.push(['libUseCopy', a]); return Promise.resolve(true); },
    render: () => calls.push(['render']),
    $: (sel) => ({ value: sel === '#slib-name' ? 'NAS' : '/mnt/nas' }),
  });
  const run = (name, el, id) => vm.runInContext(`(function (el, id) { ${caseLine(app, name, 4)} })`, c)(el, id);
  const el = (dataset, aria) => ({ dataset, getAttribute: (a) => (a === 'aria-checked' ? aria : null) });
  await run('slib-toggle', el({ k: 'a1' }, 'true'));
  assert.deepEqual(calls.at(-1), ['slibToggle', ['a1', false]]);
  await run('slib-toggle', el({ k: 'b2' }, 'false'));
  assert.deepEqual(calls.at(-1), ['slibToggle', ['b2', true]]);
  await run('slib-remove', el({ id: 'a1' }));
  assert.deepEqual(calls.at(-1), ['slibRemove', ['a1']]);
  await run('slib-rename', el({ id: 'a1', name: 'NAS Games' }));
  assert.deepEqual(calls.at(-1), ['slibRename', ['a1', 'NAS Games']]);
  await run('slib-add', el({}));
  assert.deepEqual(calls.at(-1), ['slibAdd', ['NAS', 'share', '/mnt/nas']]);
  await run('slib-pick', el({}));
  assert.deepEqual(calls.at(-1), ['slibPick']);
  await run('slib-scan', el({}));
  assert.deepEqual(calls.at(-1), ['slibScan']);
  await run('slib-use', el({ path: '/mnt/nas/sky.bdz' }), 'sky');
  assert.ok(calls.some(([cmd, a]) => cmd === 'libUseCopy' && a[0] === 'sky' && a[1] === '/mnt/nas/sky.bdz'));
  assert.ok(calls.some(([cmd]) => cmd === 'render'), 'the page is drawn again with the copy set');
});

test('the kind select redraws the form with the picked kind', () => {
  const calls = [];
  const line = app.match(/^  if \(el\.matches\('\[data-act="slib-kind"\]'\)\).*$/m)[0];
  const run = (value) => {
    const S = { slibForm: { kind: 'folder', err: 'old' } };
    const c = vm.createContext({ ...helpers, S, LIB_KINDS: { folder: 1, share: 1, server: 1 }, setSection: (k, f) => calls.push(['setSection', k, f]) });
    vm.runInContext(`(function (el) { ${line} })`, c)({ matches: (s) => s === '[data-act="slib-kind"]', value });
    return S;
  };
  assert.equal(run('server').slibForm.kind, 'server');
  assert.equal(run('server').slibForm.err, '');
  assert.equal(run('bogus').slibForm.kind, 'folder', 'a kind the core doesn\'t know falls back to folder');
  assert.deepEqual(calls.at(-1), ['setSection', 'libraries', false]);
});

// Big Picture: the same matches, in TV's rows, on the same road.
function tvBlock(matches, library) {
  const c = vm.createContext({
    ...helpers, S: { library }, LIB_LEVEL: evalObj(lineConst('LIB_LEVEL'), 'LIB_LEVEL'),
    libMatchesFor: () => matches,
  });
  vm.runInContext(tv.match(/^  function tvLibBlock\([^]*?^  }/m)[0] + '\nthis.block = tvLibBlock;', c);
  return c.block('sky');
}

test('Big Picture shows the same copies, with Use It on the installed ones', () => {
  const html = tvBlock(MATCHES.sky, { sky: {} });
  assert.match(html, /<h3>In Your Self-Hosted Libraries<\/h3>/);
  assert.match(html, /<button type="button" class="tv-item" data-f data-key="lib:0" data-tvact="slibuse" data-id="sky" data-path="\/mnt\/nas\/sky\.bdz"><span class="k">NAS Games · Sky\.bdz<small>\/mnt\/nas\/sky\.bdz · Verified<\/small><\/span><span class="tv-pill">Use It<\/span><\/button>/);
  assert.match(html, /<span class="k">My Server · Sky<small>http:\/\/10\.0\.0\.5\/sky\.zip · Metadata<\/small><\/span><span class="tv-pill">Available on My Server<\/span>/);
  const notIn = tvBlock(MATCHES.sky, {});
  assert.match(notIn, /<div class="tv-item off"><span class="k">NAS Games · Sky\.bdz/);
  assert.match(notIn, /<span class="tv-pill">Install First<\/span>/);
  assert.doesNotMatch(notIn, /data-tvact="slibuse"/);
  assert.equal(tvBlock([], { sky: {} }), '');
  assert.equal(tvBlock(null, { sky: {} }), '');
});

test("Big Picture's Use It takes the copy the same road as the desktop's", async () => {
  const calls = [];
  const c = vm.createContext({
    ...helpers, calls, sfx: () => {}, draw: () => calls.push('draw'),
    window: { libUseCopy: (i, p) => { calls.push(['libUseCopy', i, p]); return Promise.resolve(true); } },
  });
  const body = caseLine(tv, 'slibuse', 6);
  await vm.runInContext(`(function (id, el) { ${body} }).call(null, 'sky', { dataset: { path: '/mnt/nas/sky.bdz' } })`, c);
  assert.deepEqual(calls, [['libUseCopy', 'sky', '/mnt/nas/sky.bdz'], 'draw']);
});

// The texts, in every language file, with the forms each language needs.
const DIR = path.join(__dirname, '../ui/i18n');
const CODES = ['en-GB', 'es', 'es-419', 'fr', 'fr-CA', 'pt', 'pt-BR', 'it', 'de', 'nl', 'pl', 'tr', 'ru', 'uk', 'vi', 'id', 'th', 'ar', 'ja', 'zh-Hans', 'zh-Hant', 'ko'];
const NEW_TEXTS = [
  'Self-Hosted Libraries', 'Folder', 'Network Share', 'Self-Hosted Server',
  'A folder on this PC or on your network, with games in it.',
  'A network share: \\\\server\\share on Windows, or a mounted folder like /mnt/nas/Games.',
  "The address of your server's index.json, starting with http:// or https://.",
  'A library needs a name of 1 to 60 characters.',
  "That library kind doesn't exist. Pick a folder, a network share or a self-hosted server.",
  "That location doesn't work. A folder or share needs a full path, like \\\\server\\share or /mnt/nas/Games; a server needs an address that starts with http:// or https://.",
  'That library is already added.',
  "That library isn't in the list anymore.",
  "The server didn't answer. Check its address, then scan again.",
  'Metadata', 'Manual',
  'Library removed. Your files stay where they are.',
  'Rename Library',
  'A name to find the library by. Only the name changes; your files stay where they are.',
  'A name to find the library by.',
  'Library {name} added.',
  'A folder with games you already have',
  'Scan Libraries',
  'Look through every library you turned on, and match what it holds against recomps.',
  'Scanning…', '1 game found.', '{n} games found.',
  'Add a Library', 'Kind', 'Location', 'Choose Folder…',
  'No libraries yet. Add a folder, a network share or a self-hosted server below.',
  "The folders, network shares and self-hosted servers holding games you already have. The launcher reads them to offer a copy you already own on a game's page. It never changes your files. This is separate from Download sources.",
  'In Your Self-Hosted Libraries', 'Available on {name}', 'Install First', 'Use It',
];
const dicts = {};
for (const code of CODES) dicts[code] = JSON.parse(fs.readFileSync(path.join(DIR, code + '.json'), 'utf8'));

test('every new text is in every language file', () => {
  const missing = [];
  for (const code of CODES) for (const en of NEW_TEXTS) if (!(en in dicts[code])) missing.push(`${code}: ${en}`);
  assert.deepEqual(missing, []);
});

test('the counted text keeps its forms: three in Polish, Russian and Ukrainian, four in Arabic', () => {
  const bad = [];
  for (const code of ['pl', 'ru', 'uk']) if (dicts[code]['{n} games found.'].split('|').length !== 3) bad.push(code);
  if (dicts.ar['{n} games found.'].split('|').length !== 4) bad.push('ar');
  for (const code of ['en-GB', 'es', 'fr', 'de', 'ja']) if (dicts[code]['{n} games found.'].split('|').length !== 1) bad.push(code);
  assert.deepEqual(bad, []);
});

test('French is French, placeholders and all', () => {
  const fr = {
    'Self-Hosted Libraries': 'Bibliothèques auto-hébergées',
    'Network Share': 'Partage réseau',
    'Self-Hosted Server': 'Serveur auto-hébergé',
    'Scan Libraries': 'Analyser les bibliothèques',
    '{n} games found.': '{n} jeux trouvés.',
    'In Your Self-Hosted Libraries': 'Dans vos bibliothèques auto-hébergées',
    'Available on {name}': 'Disponible sur {name}',
    "Install First": "Installez-le d'abord",
    'Use It': "L'utiliser",
    'Metadata': 'Métadonnées',
  };
  const bad = [];
  for (const code of ['fr', 'fr-CA']) for (const [en, want] of Object.entries(fr)) if (dicts[code][en] !== want) bad.push(`${code}: ${en} -> ${dicts[code][en]}`);
  assert.deepEqual(bad, []);
});
