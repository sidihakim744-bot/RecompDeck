// The Compatibility Database on the game page: the core's counts and reports, the filter by
// release, the "Add a Test" form (prefilled from the game's own state, nothing guessed), the
// refused-test codes in the player's words, and the share in and out. The real compatCard and
// its helpers, run with a stubbed core.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8');
const fn = (src, name) => src.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^}`, 'm'))[0];
const topConst = (name) => app.match(new RegExp(`^const ${name} = .*$`, 'm'))[0];
const topBlock = (name) => app.match(new RegExp(`^const ${name} = \\{[^]*?^\\};`, 'm'))[0];

const esc = (x) => String(x ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const tf = (s, v) => s.replace(/\{(\w+)\}/g, (m, k) => (v && k in v ? v[k] : m));
const flush = () => new Promise((r) => setTimeout(r, 0));
const today = Math.floor(Date.now() / 1000) - 60;

const R1 = { id: 'r1', game: 'g', recomp_tag: 'v2', game_version: '1.02', os: 'windows', arch: 'x64', proton: '', deck: true, controller: 'Xbox controller', region: 'PAL', match_level: 'verified', copy_checked: true, setup_reason: '', config: '', verdict: 'runs', note: 'Runs great on my PC.', created: today, launcher: '1.0.23' };
const R2 = { id: 'r2', game: 'g', recomp_tag: 'v1', game_version: '', os: 'linux', arch: 'x64', proton: 'GE-Proton', deck: false, controller: '', region: '', match_level: 'metadata', copy_checked: false, setup_reason: 'copy', config: '', verdict: 'issues', note: 'Stutters in the second act.', created: today - 86400 * 3, launcher: '1.0.23' };
const SUM = { game: 'g', recomp_tag: null, total: 2, runs: 1, issues: 1, broken: 0, verified_copies: 1, tags: [{ recomp_tag: 'v2', total: 1, runs: 1, issues: 0, broken: 0 }, { recomp_tag: 'v1', total: 1, runs: 0, issues: 1, broken: 0 }] };

function compatCtx(more = {}) {
  const c = vm.createContext({
    S: { compat: {}, library: {}, setup: {}, view: 'game', arg: 'g', ...(more.S || {}) },
    t: (s) => s, tf, esc, N_: (s) => s, fmtNum: (n) => String(n),
    OS_NAME: { windows: 'Windows', macos: 'Mac', linux: 'Linux', android: 'Android' },
    RUN_WORD: { runs: 'Plays great', issues: 'Has problems', broken: "Won't run" },
    DECK_ICON: (n) => `<svg class="deck-ic" width="${n}"></svg>`,
    plSvg: (k, s) => `<svg class="pl-ic" data-ic="${k}" width="${s}"></svg>`,
    curLocale: () => 'en-US',
    refreshGame: () => { c.refreshed += 1; },
    toast: (m, bad) => c.toasts.push({ m, bad: !!bad }),
    fail: (e) => c.toasts.push({ m: String((e && e.message) || e), bad: true }),
    document: { getElementById: (id) => c.fields[id] },
    ...(more.over || {}),
  });
  c.calls = []; c.toasts = []; c.picks = []; c.fields = {}; c.refreshed = 0;
  c.pickResult = null;
  c.listResult = []; c.sumResult = null; c.addResult = null; c.delResult = true; c.importResult = { added: 0, skipped: 0, failed: 0 }; c.exportResult = 0; c.throwOn = null;
  c.invoke = (cmd, args) => {
    c.calls.push([cmd, args]);
    if (c.throwOn === cmd) return Promise.reject(new Error(c.throwMsg || 'compat-duplicate'));
    const out = { compat_list: c.listResult, compat_summary: c.sumResult, compat_add: c.addResult, compat_delete: c.delResult, compat_export: c.exportResult, compat_import: c.importResult }[cmd];
    return Promise.resolve(out);
  };
  c.pickFile = (opts) => { c.picks.push(opts); return Promise.resolve(c.pickResult); };
  const ago = app.match(/^const ago = [^]*?^\};/m)[0];
  vm.runInContext(
    [ago, topConst('OS_NAME'), topConst('RUN_WORD'), topBlock('COMPAT_ERR'), topConst('COMPAT_MATCH'),
      fn(app, 'compatErrText'), fn(app, 'loadCompat'), fn(app, 'compatSave'), fn(app, 'compatDel'), fn(app, 'compatExport'), fn(app, 'compatImport'), fn(app, 'compatCard')].join('\n')
    + '\nthis.compatCard = compatCard; this.loadCompat = loadCompat; this.compatSave = compatSave; this.compatDel = compatDel; this.compatExport = compatExport; this.compatImport = compatImport; this.compatErrText = compatErrText;',
    c);
  return c;
}
const loaded = (over = {}) => ({ list: [R1, R2], sum: SUM, tag: '', form: false, err: '', busy: false, loaded: true, ...over });

test('the card counts what the tests say, by verdict, and the verified copies', () => {
  const c = compatCtx({ S: { compat: { g: loaded() } } });
  const html = c.compatCard({ id: 'g' });
  assert.match(html, /Compatibility Database/);
  assert.match(html, /2 tests/);
  assert.match(html, /Plays great<\/span><b>1<\/b>/);
  assert.match(html, /Has problems<\/span><b>1<\/b>/);
  assert.match(html, /Won&#39;t run<\/span><b>0<\/b>/);
  assert.match(html, /Verified Copies · 1/);
});

test('the reports show the release, the copy, the system and the note, with a way to delete', () => {
  const c = compatCtx({ S: { compat: { g: loaded() } } });
  const html = c.compatCard({ id: 'g' });
  assert.match(html, /rverdict v-runs"><i aria-hidden="true"><\/i>Plays great/);
  assert.match(html, /compat-tag">v2</);
  assert.match(html, /Steam Deck/);
  assert.match(html, /compat-meta">1\.02 · PAL · Windows · Xbox controller · Verified</);
  assert.match(html, /rep-note" dir="auto">Runs great on my PC\./);
  assert.match(html, /data-act="compat-del" data-id="g" data-rid="r1"/);
  // The second report: through Proton on Linux, its copy matched by name only.
  assert.match(html, /compat-meta">Linux · Through Proton · Matches by Name</);
  assert.match(html, /data-rid="r2"/);
});

test('the tag filter narrows the list, and the counts come from the core per tag', async () => {
  const c = compatCtx({ S: { compat: { g: loaded() } } });
  c.S.compat.g.tag = 'v2';
  const html = c.compatCard({ id: 'g' });
  assert.match(html, /data-rid="r1"/);
  assert.doesNotMatch(html, /data-rid="r2"/);
  assert.match(html, /chip on" data-act="compat-tag" data-id="g" data-tag="v2"/);
  await c.loadCompat('g');
  const sum = c.calls.filter((x) => x[0] === 'compat_summary').pop();
  assert.equal(sum[1].recompTag, 'v2');
});

test('with one release there is nothing to filter by', () => {
  const sum = { ...SUM, tags: [{ recomp_tag: 'v2', total: 2, runs: 2, issues: 0, broken: 0 }] };
  const c = compatCtx({ S: { compat: { g: loaded({ sum }) } } });
  assert.doesNotMatch(c.compatCard({ id: 'g' }), /compat-tag" data-act/);
});

test('no tests yet, and none for the filtered release', () => {
  const emptySum = { ...SUM, total: 0, runs: 0, issues: 0, broken: 0, verified_copies: 0, tags: [] };
  const empty = compatCtx({ S: { compat: { g: loaded({ list: [], sum: emptySum }) } } });
  assert.match(empty.compatCard({ id: 'g' }), /No tests yet/);
  const filteredSum = { ...SUM, total: 0, tags: [] };
  const filtered = compatCtx({ S: { compat: { g: loaded({ list: [], tag: 'v9', sum: filteredSum }) } } });
  assert.match(filtered.compatCard({ id: 'g' }), /No tests for this version yet\./);
});

test('the list and the counts are the core\'s, read once and drawn again', async () => {
  const c = compatCtx();
  c.listResult = [R1];
  c.sumResult = SUM;
  await c.loadCompat('g');
  assert.equal(c.calls.length, 2);
  assert.equal(c.calls[0][0], 'compat_list');
  assert.equal(c.calls[0][1].id, 'g');
  assert.equal(c.calls[1][0], 'compat_summary');
  assert.equal(c.calls[1][1].id, 'g');
  // No tag picked: the summary is asked for the game as a whole.
  assert.equal(c.calls[1][1].recompTag, undefined);
  assert.equal(c.S.compat.g.loaded, true);
  assert.equal(c.S.compat.g.list.length, 1);
  assert.equal(c.refreshed, 1);
});

test('the form is prefilled from the game\'s own state, and nothing else is guessed', async () => {
  const c = compatCtx({ S: { compat: { g: loaded({ form: true }) }, library: { g: { tag: 'v1.5', match_level: 'verified' } }, setup: { g: { status: { reason: 'copy' } } } } });
  const html = c.compatCard({ id: 'g' });
  assert.match(html, /id="cf-tag" type="text" value="v1\.5"/);
  assert.match(html, /id="cf-ver"/);
  assert.match(html, /id="cf-region"/);
  assert.match(html, /id="cf-pad"/);
  assert.match(html, /aria-checked="false" id="cf-deck" data-act="compat-deck"/);
  assert.match(html, /<option value="runs">Plays great<\/option><option value="issues">Has problems<\/option><option value="broken">Won&#39;t run<\/option>/);
  assert.match(html, /id="cf-note"/);
  // Saving sends what the form holds, plus what the game's state already says.
  c.fields = { 'cf-tag': { value: ' v2 ' }, 'cf-ver': { value: '1.02' }, 'cf-region': { value: 'PAL' }, 'cf-pad': { value: 'Xbox' }, 'cf-deck': { getAttribute: () => 'true' }, 'cf-note': { value: 'Runs great.' }, 'cf-verdict': { value: 'runs' } };
  c.addResult = { id: 'r9' };
  c.listResult = [R1, R2];
  await c.compatSave('g');
  const add = c.calls.find((x) => x[0] === 'compat_add');
  assert.deepEqual(JSON.parse(JSON.stringify(add[1])), { id: 'g', report: { recomp_tag: 'v2', game_version: '1.02', region: 'PAL', controller: 'Xbox', deck: true, note: 'Runs great.', verdict: 'runs', match_level: 'verified', setup_reason: 'copy' } });
  assert.equal(c.S.compat.g.form, false);
  // A saved test is in the list again: the core is asked for it once more.
  assert.ok(c.calls.some((x) => x[0] === 'compat_list'));
});

test('a refused test is said in the player\'s words, and the form stays open', async () => {
  const c = compatCtx({ S: { compat: { g: loaded({ form: true }) } }, over: {} });
  c.throwOn = 'compat_add';
  c.throwMsg = 'compat-duplicate';
  c.fields = { 'cf-tag': { value: 'v2' }, 'cf-ver': { value: '' }, 'cf-region': { value: '' }, 'cf-pad': { value: '' }, 'cf-deck': { getAttribute: () => 'false' }, 'cf-note': { value: '' }, 'cf-verdict': { value: 'runs' } };
  await c.compatSave('g');
  assert.equal(c.S.compat.g.err, "You've already added this test.");
  assert.equal(c.S.compat.g.form, true);
  const html = c.compatCard({ id: 'g' });
  assert.match(html, /compat-err" role="alert">You&#39;ve already added this test\./);
});

test('every refused code has a plain word, and an unknown one is shown as it is', () => {
  const c = compatCtx();
  assert.equal(c.compatErrText('compat-bad-verdict'), "That verdict isn't one a test can have.");
  assert.equal(c.compatErrText('compat-bad-game'), "That test isn't for this game.");
  assert.equal(c.compatErrText('compat-bad-tag'), "That version tag doesn't fit this game.");
  assert.equal(c.compatErrText('compat-bad-version'), "That game version doesn't fit this game.");
  assert.equal(c.compatErrText('compat-bad-note'), 'That note has a problem in it.');
  assert.equal(c.compatErrText('compat-duplicate'), "You've already added this test.");
  assert.equal(c.compatErrText('compat-not-found'), "That test isn't in the list anymore.");
  // The core answers with its message as a string; an object with a code works too.
  assert.equal(c.compatErrText({ code: 'compat-duplicate' }), "You've already added this test.");
  assert.equal(c.compatErrText({ message: 'compat-bad-note' }), 'That note has a problem in it.');
  assert.equal(c.compatErrText('something-else'), 'something-else');
});

test('deleting asks the core by the report\'s id, and a refused one is said as it is', async () => {
  const c = compatCtx({ S: { compat: { g: loaded() } } });
  c.listResult = [R2];
  await c.compatDel('g', 'r1');
  assert.deepEqual(JSON.parse(JSON.stringify(c.calls.find((x) => x[0] === 'compat_delete'))), ['compat_delete', { id: 'g', reportId: 'r1' }]);
  assert.equal(c.S.compat.g.list.length, 1);
  const d = compatCtx({ S: { compat: { g: loaded() } } });
  d.throwOn = 'compat_delete';
  d.throwMsg = 'compat-not-found';
  await d.compatDel('g', 'gone');
  assert.deepEqual(d.toasts, [{ m: "That test isn't in the list anymore.", bad: true }]);
});

test('exporting picks a folder and writes the game\'s tests into it', async () => {
  const c = compatCtx();
  c.pickResult = '/home/player/Games';
  c.exportResult = 2;
  await c.compatExport('g');
  assert.deepEqual(JSON.parse(JSON.stringify(c.picks)), [{ title: 'A folder for the saved tests', directory: true }]);
  assert.deepEqual(JSON.parse(JSON.stringify(c.calls.find((x) => x[0] === 'compat_export'))), ['compat_export', { id: 'g', path: '/home/player/Games/compat-g.json' }]);
  assert.deepEqual(JSON.parse(JSON.stringify(c.toasts)), [{ m: '2 tests saved to /home/player/Games/compat-g.json.', bad: false }]);
});

test('the file\'s name keeps the game\'s id safe to write', async () => {
  const c = compatCtx();
  c.pickResult = 'C:\\Games';
  c.exportResult = 1;
  await c.compatExport('my game!');
  // A Windows folder keeps Windows' own separator, as the sources export does.
  assert.equal(c.calls.find((x) => x[0] === 'compat_export')[1].path, 'C:\\Games\\compat-my_game_.json');
});

test('importing reads the file the player picked, and says what came of it', async () => {
  const c = compatCtx();
  c.pickResult = '/home/player/compat-g.json';
  c.importResult = { added: 2, skipped: 1, failed: 1 };
  await c.compatImport('g');
  assert.deepEqual(JSON.parse(JSON.stringify(c.picks)), [{ title: 'Saved compatibility tests (JSON)', directory: false, filters: [{ name: 'JSON', extensions: ['json'] }] }]);
  assert.deepEqual(JSON.parse(JSON.stringify(c.calls.find((x) => x[0] === 'compat_import'))), ['compat_import', { path: '/home/player/compat-g.json' }]);
  assert.deepEqual(JSON.parse(JSON.stringify(c.toasts)), [
    { m: '2 tests added.', bad: false },
    { m: '1 were already there.', bad: false },
    { m: "1 couldn't be read.", bad: true },
  ]);
  assert.ok(c.calls.some((x) => x[0] === 'compat_list'));
});

test('a game that is coming soon gets no compatibility card', () => {
  const c = compatCtx();
  assert.equal(c.compatCard({ id: 'g', soon: true }), '');
  assert.equal(c.calls.length, 0);
});
