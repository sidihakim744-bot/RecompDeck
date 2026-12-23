// Prepare & Play (the core's game_readiness): the game page's card, its one button, and the same
// information and action in Big Picture. The real prepFor/prepCard/prepPlay and tvPrepBlock, run
// with a stubbed core and the page's helpers.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8');
const tv = fs.readFileSync(path.join(__dirname, '../ui/tv.js'), 'utf8');
const fn = (src, name) => src.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^}`, 'm'))[0];
const topConst = (name) => app.match(new RegExp(`^const ${name} = .*$`, 'm'))[0];
const topBlock = (name) => app.match(new RegExp(`^const ${name} = \\{[^]*?^\\};`, 'm'))[0];
const tvFn = (name) => tv.match(new RegExp(`^  (?:async )?function ${name}\\([^]*?^  }`, 'm'))[0];

const esc = (x) => String(x ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const tf = (s, v) => s.replace(/\{(\w+)\}/g, (m, k) => (v && k in v ? v[k] : m));
const flush = () => new Promise((r) => setTimeout(r, 0));

// A readiness answer as the core gives it: seven steps, one progress, one action.
const ready = (over = {}) => ({
  ready: true, progress: 100, action: 'play', missing: [], update_available: false,
  steps: [
    { key: 'installed', state: 'ok', detail: 'v1.2.0' },
    { key: 'version', state: 'ok', detail: 'v1.2.0' },
    { key: 'copy', state: 'ok' },
    { key: 'files', state: 'ok', detail: '3/3' },
    { key: 'setup', state: 'ok' },
    { key: 'disk', state: 'ok' },
    { key: 'verify', state: 'ok' },
  ],
  ...over,
});

function prepCtx(readiness, more = {}) {
  const c = vm.createContext({
    S: { prep: {}, library: {}, setup: {}, jobs: {}, setupJobs: {}, updates: {}, view: 'game', arg: 'g', os: 'windows', ...(more.S || {}) },
    t: (s) => s, tf, esc, N_: (s) => s,
    parentId: (id) => id,
    refreshGame: () => { c.refreshed += 1; },
    startInstall: (id) => { c.roads.push(['startInstall', id]); },
    updateGame: (id) => { c.roads.push(['updateGame', id]); },
    setupModal: (id) => { c.roads.push(['setupModal', id]); },
    playGame: (id) => { c.roads.push(['playGame', id]); },
    window: {}, document: { body: { classList: { contains: () => false } } },
    ...(more.over || {}),
  });
  c.calls = []; c.roads = []; c.refreshed = 0;
  c.invoke = (cmd, args) => { c.calls.push([cmd, args]); return Promise.resolve(readiness); };
  vm.runInContext(
    [topConst('PREP_LABEL'), topConst('PREP_STEP'), topBlock('PREP_MARK'),
      fn(app, 'prepKey'), fn(app, 'prepFor'), fn(app, 'prepPlay'), fn(app, 'prepCard'), fn(app, 'verifyShown')].join('\n')
    + '\nthis.prepFor = prepFor; this.prepPlay = prepPlay; this.prepCard = prepCard;',
    c);
  return c;
}
const roads = (c) => c.roads.filter((x) => ['startInstall', 'updateGame', 'setupModal', 'playGame'].includes(x[0]));

test('the card shows the core\'s seven steps, their labels, details and how far it is', async () => {
  const c = prepCtx(ready({ progress: 57 }));
  c.prepFor('g');
  await flush();
  const html = c.prepCard({ id: 'g' });
  for (const label of ['Game Installed', 'Compatible Version', 'Original Files', 'Required Files', 'Setup', 'Disk Space', 'Verified Before Launch']) assert.ok(html.includes(label), label);
  assert.match(html, /57%/);
  assert.match(html, /aria-valuenow="57"/);
  assert.ok(html.match(/st-ok/g).length >= 7);
  assert.match(html, /v1\.2\.0/);
  assert.match(html, /3\/3/);
});

test('the step marks follow the state: tick, dash, warning, spinner, cross', async () => {
  const c = prepCtx(ready({
    progress: 30,
    steps: [
      { key: 'installed', state: 'ok' }, { key: 'version', state: 'warn', detail: 'v2' },
      { key: 'copy', state: 'todo' }, { key: 'files', state: 'busy' },
      { key: 'setup', state: 'error', detail: 'cut' }, { key: 'disk', state: 'ok' }, { key: 'verify', state: 'warn' },
    ],
  }));
  c.prepFor('g');
  await flush();
  const html = c.prepCard({ id: 'g' });
  for (const cls of ['st-ok', 'st-warn', 'st-todo', 'st-busy', 'st-error']) assert.match(html, new RegExp(cls));
  for (const tip of ['Done', 'To do', 'Needs a look', 'In progress', 'Problem']) assert.ok(html.includes(tip), tip);
});

test('a step detail is escaped like everything else', async () => {
  const c = prepCtx(ready({ steps: [{ key: 'files', state: 'todo', detail: '<b>x</b>' }] }));
  c.prepFor('g');
  await flush();
  const html = c.prepCard({ id: 'g' });
  assert.match(html, /&lt;b&gt;x&lt;\/b&gt;/);
  assert.doesNotMatch(html, /<b>x<\/b>/);
});

test('the one button follows the action, and every road is an existing one', async () => {
  const cases = [
    ['install', 'Install', 'startInstall'], ['update', 'Update', 'updateGame'],
    ['copy', 'Pick Your Copy', 'setupModal'], ['setup', 'Set Up', 'setupModal'],
    ['play', 'Play', 'playGame'], ['fix', 'Set Up Again', 'setupModal'],
  ];
  for (const [action, label, road] of cases) {
    const c = prepCtx(ready({ action }));
    c.prepFor('g');
    await flush();
    const html = c.prepCard({ id: 'g' });
    assert.ok(html.includes(`data-act="prep-play" data-id="g">${label}</button>`), `${action}: ${label}`);
    assert.doesNotMatch(html, / prep-go"[^>]* disabled/);
    await c.prepPlay('g');
    assert.deepEqual(roads(c), [[road, 'g']], action);
  }
});

test('wait leaves the button waiting, and presses do nothing', async () => {
  const c = prepCtx(ready({ action: 'wait', progress: 0 }));
  c.prepFor('g');
  await flush();
  assert.match(c.prepCard({ id: 'g' }), /data-act="prep-play" data-id="g" disabled>In progress…<\/button>/);
  await c.prepPlay('g');
  assert.deepEqual(roads(c), []);
});

test('an action the launcher doesn\'t know is not pressable', async () => {
  const c = prepCtx(ready({ action: 'teleport' }));
  c.prepFor('g');
  await flush();
  assert.match(c.prepCard({ id: 'g' }), /data-act="prep-play" data-id="g" disabled>Prepare &amp; Play<\/button>/);
  await c.prepPlay('g');
  assert.deepEqual(roads(c), []);
});

test('missing files are listed, twelve at a time, and the rest counted', async () => {
  const files = Array.from({ length: 14 }, (_, i) => `file${i}.nup`);
  const c = prepCtx(ready({ action: 'copy', missing: files }));
  c.prepFor('g');
  await flush();
  const html = c.prepCard({ id: 'g' });
  assert.match(html, /Missing Files/);
  assert.equal(html.match(/<li dir="auto">/g).length, 12);
  assert.match(html, /And 2 more missing files\./);
});

test('an update on offer is said with its tag, or plainly without one', async () => {
  const c = prepCtx(ready({ update_available: true }), { S: { updates: { g: 'v2' } } });
  c.prepFor('g');
  await flush();
  assert.match(c.prepCard({ id: 'g' }), /prep-upd">Update available: v2</);
  const d = prepCtx(ready({ update_available: true }));
  d.prepFor('g');
  await flush();
  assert.match(d.prepCard({ id: 'g' }), /prep-upd">Update available</);
});

test('game_readiness is asked with the update the window already knows, once per state', async () => {
  const c = prepCtx(ready(), { S: { updates: { g: 'v2' } } });
  c.prepFor('g');
  c.prepFor('g');
  await flush();
  const asked = c.calls.filter((x) => x[0] === 'game_readiness');
  assert.equal(asked.length, 1);
  assert.equal(asked[0][1].id, 'g');
  assert.equal(asked[0][1].latest, 'v2');
  // The page was open on this game: the answer redraws it.
  assert.equal(c.refreshed, 1);
});

test('a game with no update on offer is asked with an empty latest', async () => {
  const c = prepCtx(ready());
  c.prepFor('g');
  await flush();
  assert.equal(c.calls.find((x) => x[0] === 'game_readiness')[1].latest, '');
});

test('a state that changes is read again', async () => {
  const c = prepCtx(ready());
  c.prepFor('g');
  await flush();
  c.S.library.g = { tag: 'v1', updated_at: 5 };
  c.prepFor('g');
  await flush();
  assert.equal(c.calls.filter((x) => x[0] === 'game_readiness').length, 2);
});

test('a game that is coming soon gets no readiness card', () => {
  const c = prepCtx(ready());
  assert.equal(c.prepCard({ id: 'g', soon: true }), '');
  assert.equal(c.calls.length, 0);
});

// Big Picture: the same steps, the same words, the same one button (data-tvact="prep" runs
// prepPlay, the desktop's own road).
function tvBlock(readiness) {
  const c = vm.createContext({
    S: { updates: readiness.update_available ? { g: 'v2' } : {} },
    t: (s) => s, tf, esc, N_: (s) => s,
    prepFor: () => readiness,
    glyph: (g) => `<em class="g-${g}"></em>`,
  });
  vm.runInContext([topConst('PREP_LABEL'), topConst('PREP_STEP'), topBlock('PREP_MARK')].join('\n'), c);
  vm.runInContext(tvFn('tvPrepBlock') + '\nthis.tvPrepBlock = tvPrepBlock;', c);
  return c.tvPrepBlock('g');
}

test('Big Picture shows the same steps, the progress and the update line', () => {
  const html = tvBlock(ready({ progress: 42, action: 'update', update_available: true, steps: [
    { key: 'installed', state: 'ok', detail: 'v1' }, { key: 'version', state: 'warn', detail: 'v2' },
  ] }));
  assert.match(html, /Prepare &amp; Play/);
  assert.match(html, /42%/);
  assert.match(html, /Game Installed/);
  assert.match(html, /Compatible Version/);
  assert.match(html, /st-warn/);
  assert.match(html, /Update available: v2/);
  assert.match(html, /data-tvact="prep" data-id="g">/);
  assert.match(html, />Update<\/span>/);
});

test("Big Picture's button waits when something is already running", () => {
  const html = tvBlock(ready({ action: 'wait', progress: 0 }));
  assert.match(html, /data-tvact="prep" data-id="g" disabled/);
  assert.match(html, /In progress…/);
});

test('Big Picture lists missing files, and counts the rest past four', () => {
  const html = tvBlock(ready({ action: 'copy', missing: ['a.nup', 'b.nup', 'c.nup', 'd.nup', 'e.nup', 'f.nup'] }));
  assert.match(html, /a\.nup · b\.nup · c\.nup · d\.nup/);
  assert.match(html, /And 2 more missing files\./);
});
