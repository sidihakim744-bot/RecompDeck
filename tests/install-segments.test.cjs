// One install as its segments (installSegments in app.js): the recomp's download, its
// original game's download when that job is there, and the unpacking after the recomp's
// bytes — used by the desktop's segmented bar on a game's page and in Downloads. Also the
// recomp -> original game link (S.twinOf) that groups the two jobs, and the confirmation
// that always precedes it. Ported from the phone's bar, with the desktop's rendering.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8');
const topFn = (name) => app.match(new RegExp(`^(async )?function ${name}\\([^]*?^}`, 'm'))[0];
const topConst = (name) => app.match(new RegExp(`^const ${name} = .*$`, 'm'))[0];

const t = (s) => s;
const tf = (s, values) => s.replace(/\{(\w+)\}/g, (_, k) => values[k]);
const esc = (x) => String(x ?? '');

// Copied into this realm's values, so deepEqual compares the items, not the Array types.
const plain = (v) => JSON.parse(JSON.stringify(v));
const keysOf = (segs) => plain(segs.map((s) => s.key));
const pctsOf = (segs) => plain(segs.map((s) => s.pct));

function segContext() {
  const c = vm.createContext({});
  vm.runInContext(topConst('pct') + '\n' + topFn('installSegments'), c);
  return c;
}

test('a recomp downloading alone has its download and an unpacking part not yet started', () => {
  const segs = segContext().installSegments({ phase: 'download', done: 50, total: 100 }, null);
  assert.deepEqual(keysOf(segs), ['recomp', 'unpack']);
  assert.deepEqual(pctsOf(segs), [50, 0]);
  assert.equal(segs[0].done, false);
  assert.equal(segs[1].indet, true);
});

test('a recomp past its download with its original game quarter down fills recomp and unpacking', () => {
  const segs = segContext().installSegments(
    { phase: 'verify', done: 100, total: 100 },
    { phase: 'download', done: 25, total: 100 });
  assert.deepEqual(keysOf(segs), ['recomp', 'original', 'unpack']);
  assert.deepEqual(pctsOf(segs), [100, 25, 100]);
  assert.deepEqual(plain(segs.map((s) => s.done)), [true, false, true]);
});

test('both downloads finished while the recomp unpacks leave every part done', () => {
  const segs = segContext().installSegments(
    { phase: 'unpack', step: 'place', done: 100, total: 200 },
    { phase: 'download', done: 50, total: 50 });
  assert.deepEqual(pctsOf(segs), [100, 100, 100]);
  assert.deepEqual(plain(segs.map((s) => s.done)), [true, true, true]);
  assert.deepEqual(plain(segs.map((s) => s.indet)), [false, false, false]);
});

test('no job means no segments', () => {
  const c = segContext();
  assert.deepEqual(plain(c.installSegments(null, null)), []);
  assert.deepEqual(plain(c.installSegments(undefined, undefined)), []);
});

test('segment widths follow the known sizes, and an unsized part takes their average', () => {
  const segs = segContext().installSegments(
    { phase: 'download', done: 50, total: 100 },
    { phase: 'download', done: 75, total: 300 });
  assert.deepEqual(plain(segs.map((s) => s.weight)), [100, 300, 200]);
});

test('a recomp whose job is gone beside its downloading original game reads as finished', () => {
  const segs = segContext().installSegments(null, { phase: 'download', done: 1, total: 4 });
  assert.deepEqual(keysOf(segs), ['recomp', 'original', 'unpack']);
  assert.deepEqual(pctsOf(segs), [100, 25, 100]);
});

// The Download chain (opts.chain): the original game downloads first, so its segment comes
// first and the recomp's is at 0 — not done, as it reads outside a chain.
test('in a chain, the downloading original game is first and the recomp is at 0, not done', () => {
  const segs = segContext().installSegments(null, { phase: 'download', done: 1, total: 4 }, { chain: true });
  assert.deepEqual(keysOf(segs), ['original', 'recomp', 'unpack']);
  assert.deepEqual(pctsOf(segs), [25, 0, 0]);
  assert.equal(segs[0].done, false);
  assert.equal(segs[1].done, false);
  assert.equal(segs[1].indet, true);
});

test('in a chain between the copy and the recomp, the original is done and the recomp has not started', () => {
  const segs = segContext().installSegments(null, null, { chain: true, originalDone: true });
  assert.deepEqual(keysOf(segs), ['original', 'recomp', 'unpack']);
  assert.deepEqual(pctsOf(segs), [100, 0, 0]);
});

test('in a chain, both jobs keep the original first', () => {
  const segs = segContext().installSegments(
    { phase: 'download', done: 50, total: 100 },
    { phase: 'download', done: 100, total: 100 },
    { chain: true });
  assert.deepEqual(keysOf(segs), ['original', 'recomp', 'unpack']);
  assert.deepEqual(pctsOf(segs), [100, 50, 0]);
});

test('without opts.chain the old order is unchanged, even when a chain is reported done', () => {
  const segs = segContext().installSegments(null, { phase: 'download', done: 1, total: 4 }, { originalDone: true });
  assert.deepEqual(keysOf(segs), ['recomp', 'original', 'unpack']);
  assert.deepEqual(pctsOf(segs), [100, 25, 100]);
});

test('a paused recomp keeps its downloaded share and is not done', () => {
  const segs = segContext().installSegments({ phase: 'paused', done: 1, total: 4 }, null);
  assert.equal(segs[0].pct, 25);
  assert.equal(segs[0].done, false);
  assert.equal(segs[0].indet, false);
});

// The recomp -> original game link (S.twinOf), set when the confirmed copy starts downloading.
function installContext() {
  const calls = { invoke: [] };
  const c = vm.createContext({
    S: { library: {}, jobs: {}, settings: { ui: {} } },
    t, tf,
    invoke: async (cmd, args) => {
      calls.invoke.push({ cmd, args });
      if (cmd === 'source_options') return [{ index: 0, sites: 1, hosts: [{ host: 'h.example' }] }];
      return null;
    },
    toast: () => {},
    fail: () => {},
    dlArgs: () => {},
    srcTwinReset: () => {},
    render: () => {},
  });
  vm.runInContext(topFn('pickSourceOption') + '\n' + topFn('srcHostLabel') + '\n' + topFn('sourceInstallArgs') + topFn('enqueueDl') + '\n' + topFn('startSourceInstall'), c);
  return { c, calls };
}

test('starting a confirmed original game records which recomp it belongs to', async () => {
  const { c } = installContext();
  await c.startSourceInstall('src-1', 'recomp-1');
  assert.deepEqual(plain(c.S.twinOf), { 'src-1': 'recomp-1' });
});

test('starting a source game on its own records no link', async () => {
  const { c } = installContext();
  await c.startSourceInstall('src-1');
  assert.equal(c.S.twinOf, undefined);
});

// Even a perfect score on the original game's own name still asks first: the core sends no
// exact-match flag (100 is a word share, so a subset title scores it too), and a name alone
// never starts the download. The chooser (downloadGame) is that asking now: its two steps
// are stubbed here, and what matters is that nothing starts unless the player confirms.
test('a perfect-score candidate still needs the player to confirm', async () => {
  const hits = [{ id: 'src-1', name: 'X Game', source: 'One', score: 100, field: 'game', query: 'X Game' }];
  const calls = { choices: 0, providers: 0, started: [], installs: [] };
  const c = vm.createContext({
    S: { library: {}, jobs: {}, settings: { ui: {} } },
    t, tf, esc, fmtB: String,
    parentId: (id) => id,
    byId: (id) => (id === 'recomp-1' ? { id: 'recomp-1', name: 'X Recomp' } : null),
    originName: (code) => code || '',
    CONSOLE_COLORS: {},
    invoke: async (cmd) => {
      if (cmd === 'source_candidates') return hits;
      if (cmd === 'source_options') return [{ index: 0, sites: 1, recommended: true, hosts: [{ host: 'h.example' }] }];
      return null;
    },
    DownloadSourceSelector: async () => { calls.choices++; return { copy: 'src-1' }; },
    DownloadProviderSelector: async () => { calls.providers++; return { host: 'h.example' }; },
    startSourceInstall: async (id, recompId, hostOpt) => { calls.started.push([id, recompId, hostOpt]); c.S.jobs[id] = { id, phase: 'prepare' }; },
    startInstall: async (id) => { calls.installs.push(id); },
    toast: () => {},
  });
  vm.runInContext(topFn('pickSourceOption') + '\n' + topFn('srcHostLabel') + '\n' + topFn('srcHostIsTorrent') + '\n' + topConst('DL_LIMIT_PRESETS') + '\n' + topConst('srcConsoleName') + '\n' + topConst('srcConsoleBadge') + '\n' + topFn('sourceCandidates') + '\n' + topFn('downloadGame'), c);
  await c.downloadGame('recomp-1');
  assert.equal(calls.choices, 1);
  assert.equal(calls.providers, 1);
  assert.deepEqual(calls.started, [['src-1', 'recomp-1', 'h.example']]);
  assert.deepEqual(calls.installs, []);
});

// The desktop rendering: progress() draws the segmented track (desktop .seg classes, a
// data-seg fill per part, a screen-reader label) instead of one fill, with the usual
// phase/size label untouched beside it.
function progContext(S) {
  const c = vm.createContext({ S, t, tf, esc, fmtB: String });
  const code = topConst('pct') + topConst('srcTwinId') + topConst('segJobOf') + topConst('segAnchorOf')
    + topFn('unpackStep') + topFn('progLabel') + topFn('installSegments') + topFn('segChainOpts') + topFn('segSpeakId')
    + topFn('segWord') + topFn('segInnerHTML') + topFn('segTrackHTML') + topFn('progress');
  vm.runInContext(code, c);
  return c;
}

const GROUPED_S = {
  jobs: {
    'recomp-1': { id: 'recomp-1', phase: 'download', done: 50, total: 100 },
    'src-1': { id: 'src-1', phase: 'download', done: 25, total: 100 },
  },
  paused: {},
  twinOf: { 'src-1': 'recomp-1' },
};

test('progress draws one segment per part, anchored on the recomp, with each part\'s share for a screen reader', () => {
  const html = progContext(GROUPED_S).progress('recomp-1');
  assert.match(html, /<div class="prog" data-prog="recomp-1"><div class="track segs" role="img" aria-label="Recomp 50% · Original Game 25% · Unpack & Set Up 0%">/);
  assert.match(html, /<span class="seg" style="flex:100 1 0"><i data-seg="recomp" style="width:50%"><\/i><\/span>/);
  assert.match(html, /<span class="seg indet" style="[^"]*"><i data-seg="unpack" style="width:0%"><\/i><\/span>/);
  assert.match(html, /<div class="lbl"><span>50 of 100<\/span><span><\/span><\/div>/);
});

test('progress for the original game itself draws the same recomp-anchored bar', () => {
  const html = progContext(GROUPED_S).progress('src-1');
  assert.match(html, /<div class="prog" data-prog="recomp-1">/);
  assert.match(html, /aria-label="Recomp 50% · Original Game 25% · Unpack & Set Up 0%"/);
});

test('a recomp with no original game gets its download and unpacking segments only', () => {
  const S = { jobs: { 'recomp-1': { id: 'recomp-1', phase: 'download', done: 50, total: 100 } }, paused: {} };
  const html = progContext(S).progress('recomp-1');
  assert.match(html, /data-seg="recomp"/);
  assert.match(html, /data-seg="unpack"/);
  assert.doesNotMatch(html, /data-seg="original"/);
});

test('in a chain, progress for the recomp (no job yet) shows Original first, its share speaking', () => {
  const S = {
    jobs: { 'src-1': { id: 'src-1', phase: 'download', done: 25, total: 100 } },
    paused: {},
    twinOf: { 'src-1': 'recomp-1' },
    twinChain: { 'recomp-1': { sourceId: 'src-1' } },
  };
  const html = progContext(S).progress('recomp-1');
  assert.match(html, /aria-label="Original Game 25% · Recomp 0% · Unpack & Set Up 0%"/);
  assert.match(html, /<span class="seg[^"]*" style="[^"]*"><i data-seg="original" style="width:25%"><\/i><\/span><span class="seg indet" style="[^"]*"><i data-seg="recomp" style="width:0%"><\/i>/);
});

test('after the chain hands over, the recomp download keeps Original done first (copy in, recomp not yet)', () => {
  const S = {
    jobs: { 'recomp-1': { id: 'recomp-1', phase: 'download', done: 50, total: 100 } },
    paused: {},
    twinOf: { 'src-1': 'recomp-1' },
    library: { 'src-1': { tag: 'x' } },
  };
  const html = progContext(S).progress('recomp-1');
  assert.match(html, /aria-label="Original Game 100% · Recomp 50% · Unpack & Set Up 0%"/);
});

test('with no job at all, progress keeps the single busy track', () => {
  const html = progContext({ jobs: {}, paused: {} }).progress('recomp-1');
  assert.match(html, /<div class="track busy"><i style="width:0%"><\/i><\/div>/);
  assert.doesNotMatch(html, /data-seg=/);
});

// The tick: paintProgress moves the segment fills in place on the recomp-anchored bar (no
// page re-render), and rebuilds the track only when a segment comes or goes.
function paintContext(fillKeys) {
  const wraps = {}, fills = {};
  const mkFill = (key) => {
    const wrap = { classes: new Set(), style: {}, classList: { toggle: (cl, on) => (on ? wrap.classes.add(cl) : wrap.classes.delete(cl)) } };
    const fill = { dataset: { seg: key }, style: { width: '0%' }, parentElement: wrap };
    wraps[key] = wrap; fills[key] = fill;
    return fill;
  };
  const segFills = fillKeys.map(mkFill);
  const tr = {
    classes: new Set(['segs']), attrs: {}, innerHTML: 'old',
    classList: { contains: (cl) => tr.classes.has(cl), toggle: (cl, on) => (on ? tr.classes.add(cl) : tr.classes.delete(cl)) },
    setAttribute: (k, v) => { tr.attrs[k] = v; },
  };
  const labels = [{ textContent: '' }, { textContent: '' }];
  const el = { dataset: { prog: 'recomp-1' } };
  const S = {
    jobs: {
      'recomp-1': { id: 'recomp-1', phase: 'download', done: 50, total: 100 },
      'src-1': { id: 'src-1', phase: 'download', done: 25, total: 100 },
    },
    paused: {},
    twinOf: { 'src-1': 'recomp-1' },
  };
  const c = vm.createContext({
    S, t, tf, esc, fmtB: String,
    CSS: { escape: (s) => s },
    $: (sel) => (sel === '.track' ? tr : fills[(sel.match(/data-seg="(\w+)"/) || [])[1]] || null),
    $$: (sel) => {
      if (sel.startsWith('[data-prog-bar')) return [];
      if (sel.startsWith('[data-prog=')) return sel.includes('recomp-1') ? [el] : [];
      if (sel === 'i[data-seg]') return segFills;
      if (sel === '.lbl span') return labels;
      return [];
    },
  });
  const code = topConst('pct') + topConst('srcTwinId') + topConst('segJobOf') + topConst('segAnchorOf')
    + topFn('unpackStep') + topFn('progLabel') + topFn('installSegments') + topFn('segChainOpts') + topFn('segSpeakId')
    + topFn('segWord') + topFn('segInnerHTML') + topFn('paintProgress');
  vm.runInContext(code, c);
  return { c, S, fills, wraps, tr, labels };
}

test('a tick for the original game moves its segment fill on the recomp-anchored bar', () => {
  const { c, S, fills, wraps, tr, labels } = paintContext(['recomp', 'original', 'unpack']);
  S.jobs['src-1'] = { id: 'src-1', phase: 'download', done: 75, total: 300 };
  c.paintProgress('src-1');
  assert.equal(fills.original.style.width, '25%');
  assert.equal(fills.recomp.style.width, '50%');
  assert.equal(wraps.original.style.flex, '300 1 0');
  assert.equal(tr.attrs['aria-label'], 'Recomp 50% · Original Game 25% · Unpack & Set Up 0%');
  assert.equal(tr.classes.has('busy'), false);
  assert.equal(labels[0].textContent, '50 of 100');
  assert.equal(tr.innerHTML, 'old');
});

test('in a chain, a tick for the original game paints the original-first track', () => {
  const { c, S, fills, tr } = paintContext(['original', 'recomp', 'unpack']);
  S.twinChain = { 'recomp-1': { sourceId: 'src-1' } };
  delete S.jobs['recomp-1'];
  c.paintProgress('src-1');
  assert.equal(fills.original.style.width, '25%');
  assert.equal(fills.recomp.style.width, '0%');
  assert.equal(tr.attrs['aria-label'], 'Original Game 25% · Recomp 0% · Unpack & Set Up 0%');
});

test('a tick that brings the original game in rebuilds the track with its segment', () => {
  const { c, tr } = paintContext(['recomp', 'unpack']);
  c.paintProgress('src-1');
  assert.match(tr.innerHTML, /data-seg="original"/);
});
