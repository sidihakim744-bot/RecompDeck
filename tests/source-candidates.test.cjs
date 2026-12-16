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

function context(extra = {}) {
  return vm.createContext({ S: { library: {}, jobs: {}, settings: { ui: {} } }, t, tf, esc, ...extra });
}

function sourceContext(hits, picked, recomp = { id: 'recomp', name: "Hell's Gate", game: "Dante's Inferno" }, optsById = {}) {
  const calls = { invoke: [], ask: [], started: [], installs: [], toasts: [] };
  const c = context({
    byId: (id) => (id === recomp.id ? recomp : null),
    parentId: (id) => id,
    originName: (code) => ({ genesis: 'Genesis', ps2: 'PlayStation 2' }[code] || code || ''),
    CONSOLE_COLORS: { genesis: '#1f6fd1', ps2: '#3d7dd8' },
    fmtB: String,
    invoke: async (cmd, args) => {
      calls.invoke.push({ cmd, args });
      if (cmd === 'source_candidates') return hits;
      if (cmd === 'source_options') {
        const o = optsById[args.id];
        if (o === 'throw') throw new Error('That game isn\'t in your sources anymore.');
        return o || [{ index: 0, sites: 1, recommended: true, hosts: [{ host: 'h.example' }], fileSize: '1.2 GB' }];
      }
      return null;
    },
    ask: async (title, text, buttons, cards, tvHead) => {
      calls.ask.push({ title, text, buttons, cards, tvHead });
      return typeof picked === 'function' ? picked(buttons) : picked;
    },
    startSourceInstall: async (id, recompId, hostOpt) => { calls.started.push(hostOpt === undefined ? [id, recompId] : [id, recompId, hostOpt]); c.S.jobs[id] = { id, phase: 'prepare' }; },
    startInstall: async (id) => { calls.installs.push(id); },
    toast: (text, bad) => { calls.toasts.push({ text, bad }); },
  });
  vm.runInContext(topFn('pickSourceOption') + topFn('srcHostLabel') + topFn('srcHostIsTorrent') + topConst('DL_LIMIT_PRESETS') + topConst('srcConsoleName') + topConst('srcConsoleBadge') + topFn('sourceCandidates') + topFn('downloadGame'), c);
  return { c, calls };
}

test('a source game can be offered when the recomp name differs from its original game name', async () => {
  const source = { id: 'source-dantes', name: 'Dantes Inferno', source: 'Synthetic source', query: "Dante's Inferno", score: 100 };
  const { c } = sourceContext([source], 'source-dantes');
  const choices = await c.sourceCandidates('recomp');
  assert.equal(choices.length, 1);
  assert.equal(choices[0].name, 'Dantes Inferno');
  assert.notEqual(c.byId('recomp').name, choices[0].name);
});

test('ambiguous candidates are all shown and only the explicitly picked id is downloaded', async () => {
  const hits = [
    { id: 'a', name: 'Dantes Inferno', source: 'One', score: 100 },
    { id: 'b', name: 'Dantes Inferno Divine Edition', source: 'Two', score: 100 },
    { id: 'c', name: 'Dantes Inferno (PC)', source: 'Three', score: 90 },
  ];
  const { c, calls } = sourceContext(hits, (buttons) => { const host = buttons.find((b) => b.v && b.v.host); return host ? host.v : buttons[1].v; });
  await c.downloadGame('recomp');
  // The copies, then the hosts of the picked copy.
  assert.equal(calls.ask.length, 2);
  // Choices + "Without the Original Game" + Cancel, and no recomp install yet.
  assert.equal(calls.ask[0].buttons.length, hits.length + 2);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.ask[0].buttons[hits.length].v)), { solo: true });
  assert.equal(calls.ask[0].buttons[hits.length + 1].v, null);
  assert.deepEqual(calls.started, [['b', 'recomp', 'h.example']]);
  assert.deepEqual(calls.installs, []);
  assert.deepEqual(JSON.parse(JSON.stringify(c.S.twinChain)), { recomp: { sourceId: 'b' } });
});

test('nothing is downloaded without explicit confirmation', async () => {
  const hits = [{ id: 'a', name: 'Dantes Inferno', source: 'One', score: 100 }];
  const { c, calls } = sourceContext(hits, null);
  await c.downloadGame('recomp');
  assert.equal(calls.ask.length, 1);
  assert.deepEqual(calls.started, []);
  assert.deepEqual(calls.installs, []);
  assert.equal(c.S.twinChain, undefined);
});

test('no candidate falls back to installing the recomp alone', async () => {
  const { c, calls } = sourceContext([], { copy: 'a' });
  await c.downloadGame('recomp');
  assert.deepEqual(calls.ask, []);
  assert.deepEqual(calls.started, []);
  assert.deepEqual(calls.installs, ['recomp']);
});

test('picking Without the Original Game installs only the recomp', async () => {
  const hits = [{ id: 'a', name: 'Dantes Inferno', source: 'One', score: 100 }];
  const { c, calls } = sourceContext(hits, (buttons) => buttons.find((b) => b.v && b.v.solo).v);
  await c.downloadGame('recomp');
  assert.deepEqual(calls.started, []);
  assert.deepEqual(calls.installs, ['recomp']);
  assert.equal(c.S.twinChain, undefined);
});

test('a chooser row shows the copy facts: source, score, size, debrid — the hosts wait for the next step', async () => {
  const hits = [{ id: 'a', name: 'Dantes Inferno', source: 'One', score: 90 }];
  const opts = { a: [{ index: 0, sites: 2, recommended: true, needsDebrid: true, hosts: [{ host: 'x.example' }, { host: 'y.example' }], fileSize: '700 MB' }] };
  const { c, calls } = sourceContext(hits, null, undefined, opts);
  await c.downloadGame('recomp');
  const first = calls.ask[0].buttons[0];
  assert.equal(first.tag, 'Recommended');
  assert.equal(first.badge, 'Console Not Specified');
  assert.equal(first.con, '');
  assert.match(first.sub, /One/);
  assert.match(first.sub, /90\/100/);
  assert.match(first.sub, /700 MB/);
  assert.match(first.sub, /Needs Debrid/);
  // The hoster is the next step's choice: no site count and no host names here.
  assert.doesNotMatch(first.sub, /sites|x\.example|y\.example/);
});

test('chooser rows carry their console badge and group under their console heads', async () => {
  const hits = [
    { id: 'a', name: 'Alpha Genesis', source: 'One', score: 100, console: 'genesis' },
    { id: 'b', name: 'Alpha PS2', source: 'Two', score: 90, console: 'ps2' },
    { id: 'c', name: 'Alpha Genesis Alt', source: 'Three', score: 80, console: 'genesis' },
  ];
  const { c, calls } = sourceContext(hits, (buttons) => { const host = buttons.find((b) => b.v && b.v.host); return host ? host.v : buttons.find((b) => b.v && b.v.copy === 'c').v; });
  await c.downloadGame('recomp');
  const buttons = calls.ask[0].buttons;
  // Core order inside each console, consoles in first-appearance order: a, c, then b.
  assert.deepEqual(JSON.parse(JSON.stringify(buttons.map((b) => b.head || b.label))), ['Genesis', 'Alpha Genesis', 'Alpha Genesis Alt', 'PlayStation 2', 'Alpha PS2', 'Without the Original Game', 'Cancel']);
  assert.equal(buttons[0].con, '#1f6fd1');
  assert.equal(buttons[3].con, '#3d7dd8');
  assert.equal(buttons[1].badge, 'Genesis');
  assert.equal(buttons[1].con, '#1f6fd1');
  assert.equal(buttons[2].badge, 'Genesis');
  assert.equal(buttons[4].badge, 'PlayStation 2');
  assert.equal(buttons[4].con, '#3d7dd8');
  // The core's recommended copy keeps its tag on its own row, wherever grouping puts it.
  assert.equal(buttons[1].tag, 'Recommended');
  assert.equal(buttons[2].tag, '');
  assert.equal(buttons[4].tag, '');
  assert.deepEqual(JSON.parse(JSON.stringify(buttons[5].v)), { solo: true });
  assert.equal(buttons[6].v, null);
  assert.deepEqual(calls.started, [['c', 'recomp', 'h.example']]);
});

test('a copy with no console forms its own group under the neutral badge word', async () => {
  const hits = [
    { id: 'a', name: 'Alpha PS2', source: 'One', score: 100, console: 'ps2' },
    { id: 'b', name: 'Alpha Plain', source: 'Two', score: 90, console: null },
    { id: 'c', name: 'Alpha Genesis', source: 'Three', score: 80, console: 'genesis' },
  ];
  const { c, calls } = sourceContext(hits, null);
  await c.downloadGame('recomp');
  const buttons = calls.ask[0].buttons;
  assert.deepEqual(JSON.parse(JSON.stringify(buttons.filter((b) => b.head).map((b) => [b.head, b.con]))), [['PlayStation 2', '#3d7dd8'], ['Console Not Specified', ''], ['Genesis', '#1f6fd1']]);
  const plain = buttons.find((b) => b.label === 'Alpha Plain');
  assert.equal(plain.badge, 'Console Not Specified');
  assert.equal(plain.con, '');
});

test('a single console in the chooser shows badges but no group heads', async () => {
  const hits = [
    { id: 'a', name: 'Alpha Genesis', source: 'One', score: 100, console: 'genesis' },
    { id: 'b', name: 'Alpha Genesis Alt', source: 'Two', score: 90, console: 'genesis' },
  ];
  const { c, calls } = sourceContext(hits, null);
  await c.downloadGame('recomp');
  const buttons = calls.ask[0].buttons;
  assert.equal(buttons.length, hits.length + 2);
  assert.ok(buttons.every((b) => !b.head));
  assert.deepEqual(JSON.parse(JSON.stringify(buttons.slice(0, 2).map((b) => b.badge))), ['Genesis', 'Genesis']);
});

test('an options fetch that fails shows the basic candidate instead of crashing', async () => {
  const hits = [
    { id: 'a', name: 'Dantes Inferno', source: 'One', score: 100 },
    { id: 'b', name: 'Dantes Inferno (PC)', source: 'Two', score: 90 },
  ];
  const { c, calls } = sourceContext(hits, (buttons) => { const host = buttons.find((b) => b.v && b.v.host); return host ? host.v : buttons[1].v; }, undefined, { a: 'throw' });
  await c.downloadGame('recomp');
  assert.equal(calls.ask.length, 2);
  assert.match(calls.ask[0].buttons[0].sub, /One.*100\/100/);
  assert.deepEqual(calls.started, [['b', 'recomp', 'h.example']]);
});

test('when every copy has disappeared, the recomp installs alone with a toast', async () => {
  const hits = [{ id: 'a', name: 'Dantes Inferno', source: 'One', score: 100 }];
  const { c, calls } = sourceContext(hits, { copy: 'a' }, undefined, { a: 'throw' });
  await c.downloadGame('recomp');
  assert.deepEqual(calls.ask, []);
  assert.deepEqual(calls.started, []);
  assert.deepEqual(calls.installs, ['recomp']);
  assert.match(calls.toasts[0].text, /no longer in your sources.*alone/);
});

test('picking a copy with no download left starts nothing', async () => {
  const hits = [{ id: 'a', name: 'Dantes Inferno', source: 'One', score: 100 }];
  const { c, calls } = sourceContext(hits, { copy: 'a' }, undefined, { a: [] });
  await c.downloadGame('recomp');
  assert.deepEqual(calls.started, []);
  assert.deepEqual(calls.installs, []);
  assert.equal(c.S.twinChain, undefined);
  assert.match(calls.toasts[0].text, /no download left/);
});

// The hosts step: after a copy, its host groups in the core's order, with the console badge
// as the head, the size said once in the text, Recommended and Needs Debrid on their rows,
// and a group nobody can use now shown off — never a choice.
const hostHit = [{ id: 'a', name: 'Dantes Inferno', source: 'One', score: 100, console: 'genesis' }];
const hostOpts = {
  a: [{
    index: 0, sites: 3, recommended: true, fileSize: '700 MB',
    hosts: [
      { host: 'mega.nz', links: 1, needsDebrid: true, available: false, recommended: false },
      { host: 'gofile.io', links: 2, needsDebrid: false, available: true, recommended: true },
      { host: 'torrent:0123456789abcdef0123456789abcdef01234567', links: 1, needsDebrid: false, available: true, recommended: false },
      { host: 'pixeldrain.com', links: 1, needsDebrid: false, available: true, recommended: false },
    ],
  }],
};
test('the hosts step shows every group in core order, with its badges, and cancelling it starts nothing', async () => {
  const { c, calls } = sourceContext(hostHit, (buttons) => {
    const copy = buttons.find((b) => b.v && b.v.copy === 'a');
    return copy ? copy.v : null;
  }, undefined, hostOpts);
  await c.downloadGame('recomp');
  assert.equal(calls.ask.length, 2);
  assert.equal(calls.ask[1].title, 'Dantes Inferno');
  assert.match(calls.ask[1].text, /700 MB/);
  assert.match(calls.ask[1].tvHead, /Dantes Inferno/);
  assert.match(calls.ask[1].tvHead, /700 MB/);
  const buttons = calls.ask[1].buttons;
  assert.deepEqual(JSON.parse(JSON.stringify(buttons.map((b) => b.head || b.label))), ['Genesis', 'mega.nz', 'gofile.io', 'Torrent', 'pixeldrain.com', 'Back', 'Cancel']);
  assert.equal(buttons[0].con, '#1f6fd1');
  const mega = buttons[1], gofile = buttons[2], torrent = buttons[3], pixeldrain = buttons[4];
  assert.equal(mega.off, true);
  assert.match(mega.sub, /Needs Debrid/);
  assert.equal(mega.tag, '');
  assert.equal(gofile.off, false);
  assert.equal(gofile.tag, 'Recommended');
  assert.equal(gofile.focus, true);
  assert.match(gofile.sub, /2 links/);
  assert.equal(torrent.off, false);
  assert.equal(pixeldrain.off, false);
  // The size is said once for the copy, in the text above the rows, not on every row.
  for (const b of [mega, gofile, torrent, pixeldrain]) assert.doesNotMatch(b.sub || '', /700 MB/);
  assert.deepEqual(JSON.parse(JSON.stringify(buttons[5].v)), { back: true });
  assert.equal(buttons[6].v, null);
  assert.deepEqual(calls.started, []);
  assert.deepEqual(calls.installs, []);
  assert.equal(c.S.twinChain, undefined);
});

test('choosing a host starts that copy from exactly that host', async () => {
  const { c, calls } = sourceContext(hostHit, (buttons) => {
    const host = buttons.find((b) => b.v && b.v.host === 'pixeldrain.com');
    if (host) return host.v;
    const copy = buttons.find((b) => b.v && b.v.copy === 'a');
    return copy && copy.v;
  }, undefined, hostOpts);
  await c.downloadGame('recomp');
  assert.equal(calls.ask.length, 2);
  assert.deepEqual(calls.started, [['a', 'recomp', 'pixeldrain.com']]);
  assert.deepEqual(JSON.parse(JSON.stringify(c.S.twinChain)), { recomp: { sourceId: 'a' } });
  assert.deepEqual(calls.installs, []);
});

test('a torrent host is offered as Torrent and picked by its exact label', async () => {
  const { c, calls } = sourceContext(hostHit, (buttons) => {
    // The third step (this torrent's own limit): Smart, no limit of its own.
    const smart = buttons.find((b) => b.label === 'Smart' && typeof b.v === 'number');
    if (smart) return smart.v;
    const host = buttons.find((b) => b.v && b.v.host && b.v.host.startsWith('torrent:'));
    if (host) return host.v;
    const copy = buttons.find((b) => b.v && b.v.copy === 'a');
    return copy && copy.v;
  }, undefined, hostOpts);
  await c.downloadGame('recomp');
  assert.deepEqual(calls.started, [['a', 'recomp', 'torrent:0123456789abcdef0123456789abcdef01234567']]);
});

test('an unavailable host answered for starts nothing', async () => {
  const { c, calls } = sourceContext(hostHit, (buttons) => {
    const host = buttons.find((b) => b.v && b.v.host === 'mega.nz');
    if (host) return host.v;
    const copy = buttons.find((b) => b.v && b.v.copy === 'a');
    return copy && copy.v;
  }, undefined, hostOpts);
  await c.downloadGame('recomp');
  assert.equal(calls.ask.length, 2);
  assert.deepEqual(calls.started, []);
  assert.deepEqual(calls.installs, []);
  assert.equal(c.S.twinChain, undefined);
});

test('a host the core confirmed dead is shown off with its reason, and an unknown one stays selectable', async () => {
  const opts = {
    a: [{
      index: 0, sites: 3, recommended: true, fileSize: '700 MB',
      hosts: [
        { host: 'pixeldrain.com', links: 1, needsDebrid: false, available: true, recommended: true, state: 'valid' },
        { host: 'gofile.io', links: 1, needsDebrid: false, available: true, recommended: false, state: 'unknown' },
        { host: 'send.cm', links: 2, needsDebrid: false, available: false, recommended: false, state: 'dead', stateCode: 404 },
      ],
    }],
  };
  const { c, calls } = sourceContext(hostHit, (buttons) => {
    const host = buttons.find((b) => b.v && b.v.host === 'send.cm');
    if (host) return host.v;
    const copy = buttons.find((b) => b.v && b.v.copy === 'a');
    return copy && copy.v;
  }, undefined, opts);
  await c.downloadGame('recomp');
  assert.equal(calls.ask.length, 2);
  const buttons = calls.ask[1].buttons;
  const byHost = (h) => buttons.find((b) => b.v && b.v.host === h);
  const dead = byHost('send.cm');
  assert.equal(dead.off, true);
  assert.match(dead.sub, /Dead link · 404/);
  assert.match(dead.sub, /2 links/);
  assert.equal(dead.tag, '');
  assert.equal(dead.focus, false);
  // Unknown is probed-but-unproven, not condemned: offered, pickable, no dead reason.
  const unknown = byHost('gofile.io');
  assert.equal(unknown.off, false);
  assert.doesNotMatch(unknown.sub || '', /Dead link/);
  const valid = byHost('pixeldrain.com');
  assert.equal(valid.off, false);
  assert.equal(valid.tag, 'Recommended');
  assert.equal(valid.focus, true);
  // Even answered for, the dead host starts nothing.
  assert.deepEqual(calls.started, []);
  assert.deepEqual(calls.installs, []);
  assert.equal(c.S.twinChain, undefined);
});

test('Back on the hosts step returns to the copies, and cancelling there starts nothing', async () => {
  let step = 0;
  const { c, calls } = sourceContext(hostHit, (buttons) => {
    step++;
    if (step === 1) return buttons.find((b) => b.v && b.v.copy === 'a').v;
    if (step === 2) return buttons.find((b) => b.v && b.v.back).v;
    return null;
  }, undefined, hostOpts);
  await c.downloadGame('recomp');
  assert.equal(calls.ask.length, 3);
  assert.ok(calls.ask[2].buttons.some((b) => b.v && b.v.copy === 'a'));
  assert.ok(calls.ask[2].buttons.some((b) => b.v && b.v.solo));
  assert.deepEqual(calls.started, []);
  assert.deepEqual(calls.installs, []);
  assert.equal(c.S.twinChain, undefined);
});

test('a copy with a single host group still shows its hosts step', async () => {
  const opts = { a: [{ index: 0, sites: 1, recommended: true, hosts: [{ host: 'only.example', links: 1, needsDebrid: false, available: true, recommended: true }] }] };
  const { c, calls } = sourceContext(hostHit, (buttons) => {
    const host = buttons.find((b) => b.v && b.v.host);
    if (host) return host.v;
    const copy = buttons.find((b) => b.v && b.v.copy === 'a');
    return copy && copy.v;
  }, undefined, opts);
  await c.downloadGame('recomp');
  assert.equal(calls.ask.length, 2);
  assert.equal(calls.ask[1].buttons[1].label, 'only.example');
  assert.deepEqual(calls.started, [['a', 'recomp', 'only.example']]);
});

test('when every host is unavailable the hosts step says so and offers no active host', async () => {
  const opts = {
    a: [{
      index: 0, sites: 2, recommended: true, fileSize: '700 MB',
      hosts: [
        { host: 'mega.nz', links: 1, needsDebrid: true, available: false, recommended: false },
        { host: '1fichier.com', links: 3, needsDebrid: true, available: false, recommended: false },
      ],
    }],
  };
  const { c, calls } = sourceContext(hostHit, (buttons) => {
    const copy = buttons.find((b) => b.v && b.v.copy === 'a');
    return copy ? copy.v : null;
  }, undefined, opts);
  await c.downloadGame('recomp');
  assert.equal(calls.ask.length, 2);
  assert.match(calls.ask[1].text, /That game has no download left\./);
  const buttons = calls.ask[1].buttons;
  const hosts = buttons.filter((b) => b.v && b.v.host);
  assert.equal(hosts.length, 2);
  assert.ok(hosts.every((b) => b.off === true));
  assert.ok(buttons.some((b) => b.v && b.v.back));
  assert.ok(!buttons.some((b) => b.v && b.v.host && !b.off));
  assert.deepEqual(calls.started, []);
  assert.deepEqual(calls.installs, []);
  assert.equal(c.S.twinChain, undefined);
});

test('picking a copy whose options failed keeps the plain refusal, with no hosts step', async () => {
  const hits = [
    { id: 'a', name: 'Dantes Inferno', source: 'One', score: 100 },
    { id: 'b', name: 'Dantes Inferno (PC)', source: 'Two', score: 90 },
  ];
  const { c, calls } = sourceContext(hits, (buttons) => buttons[0].v, undefined, { a: 'throw' });
  await c.downloadGame('recomp');
  assert.equal(calls.ask.length, 1);
  assert.deepEqual(calls.started, []);
  assert.deepEqual(calls.installs, []);
  assert.match(calls.toasts[0].text, /no download left/);
});

// ask() itself (account.js): an off row is disabled on the desktop and is not counted in
// the index Big Picture answers with, exactly like a group head.
const accountSrc = fs.readFileSync(path.join(__dirname, '../ui/account.js'), 'utf8');
const topFnIn = (src, name) => src.match(new RegExp(`^(async )?function ${name}\\([^]*?^}`, 'm'))[0];

function askContext({ tv, tvAnswer = 0 }) {
  const calls = { tvAsk: [], html: '', onClick: null, closed: false, observer: null, box: null };
  const box = { isConnected: true, querySelector: () => null };
  calls.box = box;
  const c = context({
    inTV: () => tv,
    window: { tvAsk: async (title, items, head) => { calls.tvAsk.push({ title, items, head }); return tvAnswer; } },
    modal: (html, onClick) => { calls.html = html; calls.onClick = onClick; return box; },
    document: { body: {} },
    MutationObserver: class { constructor(cb) { calls.observer = cb; } observe() {} disconnect() {} },
  });
  vm.runInContext(topFnIn(accountSrc, 'ask'), c);
  return { c, calls };
}

const askButtons = [
  { head: 'Genesis', con: '#1f6fd1' },
  { label: 'mega.nz', sub: 'Needs Debrid', off: true, v: { host: 'mega.nz' } },
  { label: 'gofile.io', sub: '2 links', tag: 'Recommended', v: { host: 'gofile.io' } },
  { label: 'pixeldrain.com', v: { host: 'pixeldrain.com' } },
  { label: 'Back', v: { back: true } },
  { label: 'Cancel', v: null },
];

test('ask in Big Picture does not count heads or off rows in its answer', async () => {
  const { c, calls } = askContext({ tv: true, tvAnswer: 1 });
  const picked = await c.ask('Dantes Inferno', '', askButtons, true, '<h3>Dantes Inferno</h3>');
  assert.deepEqual(JSON.parse(JSON.stringify(picked)), { host: 'pixeldrain.com' });
  assert.equal(calls.tvAsk[0].items[0].head, 'Genesis');
  assert.equal(calls.tvAsk[0].items[1].off, true);
  assert.equal(calls.tvAsk[0].items[2].label, 'gofile.io');
});

test('ask on the desktop renders an off row disabled and a click on it picks nothing', async () => {
  const { c, calls } = askContext({ tv: false });
  const pending = c.ask('Dantes Inferno', '<p>700 MB</p>', askButtons, true);
  assert.match(calls.html, /pick-card pick-btn off" data-x="b1" disabled aria-disabled="true"/);
  assert.equal((calls.html.match(/aria-disabled=/g) || []).length, 1);
  const close = () => { calls.closed = true; calls.box.isConnected = false; };
  calls.onClick({ dataset: { x: 'b1' } }, close);
  assert.equal(calls.closed, false);
  calls.onClick({ dataset: { x: 'b2' } }, close);
  assert.equal(calls.closed, true);
  calls.observer(null, { disconnect: () => {} });
  assert.deepEqual(JSON.parse(JSON.stringify(await pending)), { host: 'gofile.io' });
});

// Big Picture's sheet (tv.js): an off row is a disabled button with no focus and no run,
// so the pad skips it and Back/Cancel stay reachable; tvAsk counts only the usable rows.
function tvAskContext() {
  const calls = { sheet: null };
  const c = context({
    TV: { on: true, sheet: {} },
    setTimeout,
    sheet: (title, items, cls, head) => { calls.sheet = { title, items, cls, head }; },
  });
  c.window = {};
  const snippet = tvSrc.match(/window\.tvAsk = \(title, items, head\) => new Promise\(\(res\) => \{[^]*?\n  \}\);/)[0];
  vm.runInContext(snippet, c);
  return { c, calls };
}

test('tvAsk gives an off row no run and does not count it', async () => {
  const { c, calls } = tvAskContext();
  const pending = c.window.tvAsk('Dantes Inferno', [
    { head: 'Genesis', con: '#1f6fd1' },
    { label: 'mega.nz', off: true },
    { label: 'gofile.io' },
    { label: 'pixeldrain.com' },
    { label: 'Back' },
    { label: 'Cancel' },
  ], '<h3>Dantes Inferno</h3>');
  assert.equal(calls.sheet.cls, 'sreq');
  assert.equal(calls.sheet.items[1].run, undefined);
  calls.sheet.items[3].run();
  assert.equal(await pending, 1);
});

test('the TV sheet renders an off row disabled, unfocused and without a sheet index', async () => {
  const el = { className: '', innerHTML: '' };
  const calls = { focused: 'unset' };
  const c = context({
    TV: {},
    document: { createElement: () => el },
    stage: () => ({ append: () => {} }),
    focus: (node) => { calls.focused = node; },
    focused: () => null,
    sfx: () => {},
    svg: (name) => `[${name}]`,
    $: () => null,
  });
  const snippet = tvSrc.match(/function sheet\(title, items, cls, head\) \{[\s\S]*?\n  \}/)[0];
  vm.runInContext(snippet, c);
  c.sheet('Dantes Inferno', [
    { head: 'Genesis', con: '#1f6fd1' },
    { label: 'mega.nz', sub: 'Needs Debrid', off: true },
    { label: 'gofile.io', tag: 'Recommended' },
    { label: 'Back', icon: 'chevL' },
  ], 'sreq', '<h3>Dantes Inferno</h3>');
  assert.match(el.innerHTML, /tv-sh-head/);
  const at = el.innerHTML.indexOf('mega.nz');
  const offRow = el.innerHTML.slice(el.innerHTML.lastIndexOf('<button', at), el.innerHTML.indexOf('</button>', at));
  assert.match(offRow, /class="tv-item off"/);
  assert.match(offRow, /disabled aria-disabled="true"/);
  assert.doesNotMatch(offRow, /data-f/);
  assert.doesNotMatch(offRow, /data-sheet/);
  const goAt = el.innerHTML.indexOf('gofile.io');
  const goRow = el.innerHTML.slice(el.innerHTML.lastIndexOf('<button', goAt), el.innerHTML.indexOf('</button>', goAt));
  assert.match(goRow, /data-f/);
  assert.match(goRow, /data-sheet="2"/);
});

test('already installed or downloading source games are not offered again', async () => {
  const hits = [
    { id: 'installed', name: 'Dantes Inferno', score: 100 },
    { id: 'downloading', name: 'Dantes Inferno Divine Edition', score: 90 },
    { id: 'fresh', name: 'Dantes Inferno (PC)', score: 80 },
  ];
  const { c } = sourceContext(hits, null);
  c.S.library = { installed: true };
  c.S.jobs = { downloading: { phase: 'download' } };
  const choices = await c.sourceCandidates('recomp');
  assert.deepEqual(choices.map((x) => x.id), ['fresh']);
});

function matchContext(invoke, picked, opts = {}) {
  const calls = { ask: [], setup: [], discover: [], toast: [] };
  const c = context({
    invoke: async (cmd, args) => {
      if (cmd === 'source_setup') {
        calls.setup.push(args);
        if (opts.failSetup) throw new Error('setup refused');
      }
      return invoke(cmd, args);
    },
    ask: async (title, text, buttons) => { calls.ask.push({ title, text, buttons }); return picked; },
    go: (page, arg) => { calls.discover.push({ page, arg }); },
    toast: (text, bad) => { calls.toast.push({ text, bad }); },
    fail: () => {},
    refreshState: async () => {},
  });
  if (opts.setup) c.S.setup = opts.setup;
  vm.runInContext(topFn('matchSource'), c);
  return { c, calls };
}

test('a verified dump hit runs source_setup without asking', async () => {
  const hit = { recomp: 'recomp', name: 'Recomp', input: 'game', file: '/tmp/synthetic-game', level: 'verified', points: 3, alike: 50, checkable: true, prepare: '' };
  const { c, calls } = matchContext(async (cmd) => {
    if (cmd === 'source_match') return [hit];
    return null;
  }, null);
  await c.matchSource('source-game', 'Synthetic Game');
  assert.deepEqual(calls.ask, []);
  assert.equal(calls.setup.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.setup[0])), { recomp: 'recomp', input: 'game', file: '/tmp/synthetic-game' });
  assert.match(calls.toast[0].text, /Recomp is set up\. Press Play\./);
});

test('a verified hit whose direct source_setup fails falls back to the dialogue', async () => {
  const hit = { recomp: 'recomp', name: 'Recomp', input: 'game', file: '/tmp/synthetic-game', level: 'verified', points: 3, alike: 50, checkable: true, prepare: '' };
  const { c, calls } = matchContext(async (cmd) => {
    if (cmd === 'source_match') return [hit];
    return null;
  }, -1, { failSetup: true });
  await c.matchSource('source-game', 'Synthetic Game');
  assert.equal(calls.setup.length, 1);
  assert.equal(calls.ask.length, 1);
  assert.match(calls.ask[0].text, /Its files check out/);
});

test('a verified hit already set up ready with this file is not set up again', async () => {
  const hit = { recomp: 'recomp', name: 'Recomp', input: 'game', file: '/tmp/synthetic-game', level: 'verified', points: 3, alike: 50, checkable: true, prepare: '' };
  const { c, calls } = matchContext(async (cmd) => {
    if (cmd === 'source_match') return [hit];
    return null;
  }, null, { setup: { recomp: { copy: '/tmp/synthetic-game', inputs_ready: true } } });
  await c.matchSource('source-game', 'Synthetic Game');
  assert.deepEqual(calls.ask, []);
  assert.deepEqual(calls.setup, []);
  assert.match(calls.toast[0].text, /Recomp is set up\. Press Play\./);
});

test('a metadata hit with a file still asks before source_setup runs', async () => {
  const hit = { recomp: 'recomp', name: 'Recomp', input: 'game', file: '/tmp/synthetic-game', level: 'metadata', points: 0, alike: 80, checkable: true, prepare: '' };
  const { c, calls } = matchContext(async (cmd) => {
    if (cmd === 'source_match') return [hit];
    return null;
  }, 0);
  await c.matchSource('source-game', 'Synthetic Game');
  assert.equal(calls.ask.length, 1);
  assert.equal(calls.setup.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.setup[0])), { recomp: 'recomp', input: 'game', file: '/tmp/synthetic-game' });
});

test('confirmed metadata matching selects the recomp and asks for its files', async () => {
  const hit = { recomp: 'recomp', name: 'Recomp', input: 'game', file: '', level: 'metadata', points: 0, alike: 80, checkable: true, prepare: '' };
  const { c, calls } = matchContext(async (cmd) => {
    if (cmd === 'source_match') return [hit];
    return null;
  }, 0);
  await c.matchSource('source-game', 'Synthetic Game');
  assert.equal(calls.ask.length, 1);
  assert.match(calls.ask[0].text, /The name matches: confirm it/);
  assert.deepEqual(calls.setup, []);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.discover)), [{ page: 'game', arg: 'recomp' }]);
});

test('manual matching selects a recomp that has nothing to check by', async () => {
  const hit = { recomp: 'recomp', name: 'Recomp', input: 'game', file: '', level: 'manual', points: 0, alike: 60, checkable: false, prepare: '' };
  const { c, calls } = matchContext(async (cmd) => {
    if (cmd === 'source_match') return [hit];
    return null;
  }, 0);
  await c.matchSource('source-game', 'Synthetic Game');
  assert.equal(calls.ask.length, 1);
  assert.match(calls.ask[0].text, /Nothing to check it by: pick its files yourself/);
  assert.deepEqual(calls.setup, []);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.discover)), [{ page: 'game', arg: 'recomp' }]);
});

test('matchSource no-candidate keeps manual setup and opens a human recomp choice', async () => {
  const { c, calls } = matchContext(async () => [], null);
  await c.matchSource('source-game', 'Synthetic Game');
  assert.deepEqual(JSON.parse(JSON.stringify(calls.discover)), [{ page: 'discover' }]);
  assert.equal(c.S.q, 'Synthetic Game');
  assert.equal(calls.setup.length, 0);
  assert.match(calls.toast[0].text, /pick one yourself/);
});

// The note on a recomp's page: the original game, when one of the player's sources has it.
const badgeCode = [
  app.match(/^const SRC_TWIN = .*$/m)[0],
  app.match(/^const srcTwinReset = .*$/m)[0],
].join('\n');

function badgeContext(hits, onCandidates) {
  const calls = { invoke: [] };
  const state = { el: { dataset: {}, isConnected: true, innerHTML: '' } };
  const c = context({
    byId: (id) => (id === 'recomp' ? { id: 'recomp', name: "Hell's Gate" } : null),
    document: { querySelector: () => state.el },
    CSS: { escape: (s) => s },
    DISC_S: '<svg class="disc"></svg>',
    originName: (code) => ({ genesis: 'Genesis', ps2: 'PlayStation 2' }[code] || code || ''),
    CONSOLE_COLORS: { genesis: '#1f6fd1', ps2: '#3d7dd8' },
    invoke: async (cmd, args) => {
      calls.invoke.push({ cmd, args });
      if (cmd === 'source_candidates') {
        if (onCandidates) onCandidates(state);
        return hits;
      }
      if (cmd === 'source_list') return [{ url: 'file:///source.json', enabled: true }];
      return null;
    },
  });
  vm.runInContext(badgeCode + '\n' + topConst('srcConsoleName') + topConst('srcConsoleBadge') + topFn('srcConBadgeHtml') + topFn('sourceCandidates') + topFn('srcNoteHtml') + topFn('paintSrcBadge'), c);
  // `const` stays out of the context's globals: the test needs the cache to age it.
  vm.runInContext('globalThis.__srcTwin = SRC_TWIN;', c);
  return { c, calls, state };
}

test('the original game found in a source is shown on the recomp page', async () => {
  const hits = [{ id: 'src-1', name: 'Def Jam Vendetta (PS2)', source: 'Console clean', score: 100 }];
  const { c, calls, state } = badgeContext(hits);
  await c.paintSrcBadge('recomp');
  assert.match(state.el.innerHTML, /Def Jam Vendetta \(PS2\)/);
  // Information only: the page's one download button is the main button.
  assert.doesNotMatch(state.el.innerHTML, /<button/);
  assert.match(state.el.innerHTML, /Original game available/);
  const asked = calls.invoke.filter((x) => x.cmd === 'source_candidates');
  assert.equal(asked.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(asked[0].args)), { id: 'recomp' });
});

test('the note carries the best copy console badge and the +N count, with no button', async () => {
  const hits = [
    { id: 'src-1', name: 'Def Jam Vendetta', source: 'Console clean', score: 100, console: 'ps2' },
    { id: 'src-2', name: 'Def Jam Vendetta (Genesis)', source: 'Other', score: 90, console: 'genesis' },
  ];
  const { c, state } = badgeContext(hits);
  await c.paintSrcBadge('recomp');
  assert.match(state.el.innerHTML, /class="src-kick">Original game available<span class="src-more">\+1<\/span>/);
  assert.match(state.el.innerHTML, /<b class="src-name">Def Jam Vendetta<\/b>/);
  assert.match(state.el.innerHTML, /<span class="src-con" style="--con:#3d7dd8"><i aria-hidden="true"><\/i>PlayStation 2<\/span>/);
  assert.doesNotMatch(state.el.innerHTML, /Genesis/);
  assert.doesNotMatch(state.el.innerHTML, /<button/);
});

test('a best copy with no console shows the neutral console badge on the note', async () => {
  const hits = [{ id: 'src-1', name: 'Def Jam Vendetta', source: 'Console clean', score: 100, console: null }];
  const { c, state } = badgeContext(hits);
  await c.paintSrcBadge('recomp');
  assert.match(state.el.innerHTML, /<span class="src-con none"><i aria-hidden="true"><\/i>Console Not Specified<\/span>/);
  assert.doesNotMatch(state.el.innerHTML, /src-more/);
  assert.doesNotMatch(state.el.innerHTML, /<button/);
});

test('no original game in the sources leaves the page without a note', async () => {
  const { c, state } = badgeContext([]);
  await c.paintSrcBadge('recomp');
  assert.equal(state.el.innerHTML, '');
});

test('the sources are asked for once, not on every redraw', async () => {
  const hits = [{ id: 'src-1', name: 'Def Jam Vendetta (PS2)', score: 100 }];
  const { c, calls } = badgeContext(hits);
  await c.paintSrcBadge('recomp');
  await c.paintSrcBadge('recomp');
  assert.equal(calls.invoke.filter((x) => x.cmd === 'source_candidates').length, 1);
});

test('the note goes on the box that is in the page when the core answers', async () => {
  const hits = [{ id: 'src-1', name: 'Def Jam Vendetta (PS2)', score: 100 }];
  // The page is drawn again while the core is answering: the box the note was asked for is gone.
  const { c, state } = badgeContext(hits, (s) => { s.el = { dataset: {}, isConnected: true, innerHTML: '' }; });
  await c.paintSrcBadge('recomp');
  assert.match(state.el.innerHTML, /Def Jam Vendetta \(PS2\)/);
});

test('an empty lookup is tried again on a later redraw', async () => {
  const { c, calls, state } = badgeContext([]);
  await c.paintSrcBadge('recomp');
  assert.equal(state.el.innerHTML, '');
  // The lookup is retried, but not in a tight loop: the second call in the same moment is skipped.
  await c.paintSrcBadge('recomp');
  assert.equal(calls.invoke.filter((x) => x.cmd === 'source_candidates').length, 1);
  // Later on, the next redraw asks again.
  state.el = { dataset: {}, isConnected: true, innerHTML: '' };
  c.__srcTwin.asked.recomp = 0;
  await c.paintSrcBadge('recomp');
  assert.equal(calls.invoke.filter((x) => x.cmd === 'source_candidates').length, 2);
});

// The note on a downloaded original game's page: which recomp its copy is for, as the core
// recorded it on its Installed entry (match_recomp / match_level / match_name).
function srcMatchContext(inst) {
  const state = { el: { dataset: {}, isConnected: true, innerHTML: '' } };
  const c = context({
    S: { library: { 'src-game': inst }, jobs: {}, settings: { ui: {} } },
    byId: (id) => (id === 'src-game' ? { id: 'src-game', name: 'Def Jam Vendetta (PS2)', source: 'Console clean' } : null),
    document: { querySelector: () => state.el },
    CSS: { escape: (s) => s },
    DISC_S: '<svg class="disc"></svg>',
  });
  vm.runInContext(topFn('srcMatchHtml') + topFn('paintSrcBadge'), c);
  return { c, state };
}

test('a verified association is shown on the downloaded game page, with Set Up', async () => {
  const { c, state } = srcMatchContext({ match_recomp: 'recomp', match_level: 'verified', match_name: "Hell's Gate" });
  await c.paintSrcBadge('src-game');
  assert.match(state.el.innerHTML, /This copy checks out for Hell's Gate\./);
  assert.match(state.el.innerHTML, /data-act="src-match" data-id="src-game"/);
  assert.match(state.el.innerHTML, /Set Up/);
});

test('a metadata association is shown as a name to confirm on the downloaded game page', async () => {
  const { c, state } = srcMatchContext({ match_recomp: 'recomp', match_level: 'metadata', match_name: "Hell's Gate" });
  await c.paintSrcBadge('src-game');
  assert.match(state.el.innerHTML, /The name matches Hell's Gate: confirm it\./);
  assert.match(state.el.innerHTML, /data-act="src-match"/);
});

test('a downloaded game with no recorded recomp shows no note', async () => {
  const { c, state } = srcMatchContext({});
  await c.paintSrcBadge('src-game');
  assert.equal(state.el.innerHTML, '');
});

test('a downloaded game recorded at level none shows no note', async () => {
  const { c, state } = srcMatchContext({ match_recomp: 'recomp', match_level: 'none', match_name: "Hell's Gate" });
  await c.paintSrcBadge('src-game');
  assert.equal(state.el.innerHTML, '');
});

// Easy Setup's Choose for the game's files, when a copy for this recomp was already downloaded
// (source_copy_for): offered first, and only choosing it sets the input.
function downloadedCopyContext({ su, copy, hits, picked, failCopy = false }) {
  const calls = { invoke: [], ask: [], setupInput: [], sourceSetup: [], refreshed: 0 };
  const c = context({
    S: { library: {}, jobs: {}, settings: { ui: {} }, setup: { recomp: su } },
    byId: () => ({ id: 'recomp', name: "Hell's Gate" }),
    invoke: async (cmd, args) => {
      calls.invoke.push({ cmd, args });
      if (cmd === 'source_copy_for') { if (failCopy) throw new Error('no core'); return copy; }
      if (cmd === 'source_match') return hits;
      if (cmd === 'setup_input_set') { calls.setupInput.push(args); return null; }
      if (cmd === 'source_setup') { calls.sourceSetup.push(args); return null; }
      if (cmd === 'game_setup') return su;
      return null;
    },
    ask: async (title, text, buttons) => {
      calls.ask.push({ title, text, buttons });
      return typeof picked === 'function' ? picked(buttons) : picked;
    },
    refreshState: async () => { calls.refreshed++; },
    fail: () => {},
  });
  vm.runInContext(topFn('sourceCopyFor') + topFn('applyDownloadedCopy') + topFn('offerDownloadedCopy'), c);
  return { c, calls };
}

const downloadedCopy = { id: 'src-1', name: 'Def Jam Vendetta (PS2)', level: 'metadata', source: 'Console clean' };
const useIt = (buttons) => buttons.find((b) => b.v === 'use').v;

test('choosing the downloaded copy sets the named game input, as the picker would', async () => {
  const su = { inputs: [{ id: 'game-file', role: 'game', active: true }, { id: 'key-1', role: 'key', active: true }] };
  const { c, calls } = downloadedCopyContext({
    su, copy: downloadedCopy, picked: useIt,
    hits: [{ recomp: 'recomp', input: 'game-file', file: '/games/defjam.iso', level: 'metadata' }],
  });
  const ns = {};
  const ok = await c.offerDownloadedCopy('recomp', 'game-file', ns);
  assert.equal(ok, true);
  const askedCopy = calls.invoke.find((x) => x.cmd === 'source_copy_for');
  assert.deepEqual(JSON.parse(JSON.stringify(askedCopy.args)), { recompId: 'recomp' });
  assert.equal(calls.ask.length, 1);
  assert.equal(calls.ask[0].buttons[0].label, 'Use the Copy You Downloaded');
  assert.equal(calls.ask[0].buttons[0].v, 'use');
  assert.equal(calls.ask[0].buttons[1].label, 'Pick Files Yourself');
  assert.equal(calls.setupInput.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.setupInput[0])), { id: 'recomp', input: 'game-file', path: '/games/defjam.iso', pending: true });
  assert.equal(ns.picked['game-file'], true);
  assert.deepEqual(calls.sourceSetup, []);
});

test('choosing the downloaded copy fills the legacy game copy box, as the picker would', async () => {
  const su = { kind: 'iso', inputs: [] };
  const { c, calls } = downloadedCopyContext({
    su, copy: { ...downloadedCopy, level: 'verified' }, picked: useIt,
    hits: [{ recomp: 'recomp', input: 'game', file: '/games/defjam.iso', level: 'verified' }],
  });
  const ns = {};
  const ok = await c.offerDownloadedCopy('recomp', 'game', ns);
  assert.equal(ok, true);
  assert.equal(ns.copy, '/games/defjam.iso');
  assert.deepEqual(calls.ask, []);
  assert.deepEqual(calls.setupInput, []);
  assert.deepEqual(calls.sourceSetup, []);
});

test('a verified downloaded copy is applied without asking', async () => {
  const su = { inputs: [{ id: 'game-file', role: 'game', active: true }] };
  const { c, calls } = downloadedCopyContext({
    su, copy: { ...downloadedCopy, level: 'verified' }, picked: 'pick',
    hits: [{ recomp: 'recomp', input: 'game-file', file: '/games/defjam.iso', level: 'verified' }],
  });
  const ns = {};
  const ok = await c.offerDownloadedCopy('recomp', 'game-file', ns);
  assert.equal(ok, true);
  assert.deepEqual(calls.ask, []);
  assert.equal(calls.setupInput.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.setupInput[0])), { id: 'recomp', input: 'game-file', path: '/games/defjam.iso', pending: true });
  assert.equal(ns.picked['game-file'], true);
});

test('a metadata downloaded copy still asks before it is applied', async () => {
  const su = { inputs: [{ id: 'game-file', role: 'game', active: true }] };
  const { c, calls } = downloadedCopyContext({
    su, copy: downloadedCopy, picked: useIt,
    hits: [{ recomp: 'recomp', input: 'game-file', file: '/games/defjam.iso', level: 'metadata' }],
  });
  const ns = {};
  const ok = await c.offerDownloadedCopy('recomp', 'game-file', ns);
  assert.equal(ok, true);
  assert.equal(calls.ask.length, 1);
  assert.equal(calls.ask[0].buttons[0].label, 'Use the Copy You Downloaded');
  assert.equal(calls.ask[0].buttons[1].label, 'Pick Files Yourself');
  assert.equal(calls.setupInput.length, 1);
});

test('the declined memory does not hold back a verified downloaded copy', async () => {
  const su = { inputs: [{ id: 'game-file', role: 'game', active: true }] };
  const { c, calls } = downloadedCopyContext({
    su, copy: { ...downloadedCopy, level: 'verified' }, picked: 'pick',
    hits: [{ recomp: 'recomp', input: 'game-file', file: '/games/defjam.iso', level: 'verified' }],
  });
  c.S.srcCopyDeclined = { 'recomp\nsrc-1': true };
  const ok = await c.offerDownloadedCopy('recomp', 'game-file', {});
  assert.equal(ok, true);
  assert.deepEqual(calls.ask, []);
  assert.equal(calls.setupInput.length, 1);
});

test('declining the downloaded copy sets nothing and leaves the normal picker', async () => {
  const su = { inputs: [{ id: 'game-file', role: 'game', active: true }] };
  const { c, calls } = downloadedCopyContext({
    su, copy: downloadedCopy, picked: 'pick',
    hits: [{ recomp: 'recomp', input: 'game-file', file: '/games/defjam.iso', level: 'metadata' }],
  });
  const ns = {};
  const ok = await c.offerDownloadedCopy('recomp', 'game-file', ns);
  assert.equal(ok, false);
  assert.deepEqual(calls.setupInput, []);
  assert.deepEqual(calls.sourceSetup, []);
  assert.equal(calls.invoke.some((x) => x.cmd === 'source_match'), false);
  assert.deepEqual(ns, {});
});

test('dismissing the downloaded copy offer sets nothing', async () => {
  const su = { inputs: [{ id: 'game-file', role: 'game', active: true }] };
  const { c, calls } = downloadedCopyContext({
    su, copy: downloadedCopy, picked: null,
    hits: [{ recomp: 'recomp', input: 'game-file', file: '/games/defjam.iso', level: 'metadata' }],
  });
  const ns = {};
  const ok = await c.offerDownloadedCopy('recomp', 'game-file', ns);
  assert.equal(ok, false);
  assert.deepEqual(calls.setupInput, []);
  assert.deepEqual(calls.sourceSetup, []);
  assert.deepEqual(ns, {});
});

test('a downloaded copy declined once is not offered again in the same session', async () => {
  const su = { inputs: [{ id: 'game-file', role: 'game', active: true }] };
  const { c, calls } = downloadedCopyContext({
    su, copy: downloadedCopy, picked: 'pick',
    hits: [{ recomp: 'recomp', input: 'game-file', file: '/games/defjam.iso', level: 'metadata' }],
  });
  assert.equal(await c.offerDownloadedCopy('recomp', 'game-file', {}), false);
  assert.equal(await c.offerDownloadedCopy('recomp', 'game-file', {}), false);
  assert.equal(calls.ask.length, 1);
});

test('no downloaded copy: no offer is shown and nothing is set', async () => {
  const su = { inputs: [{ id: 'game-file', role: 'game', active: true }] };
  const { c, calls } = downloadedCopyContext({ su, copy: null, hits: [], picked: useIt });
  assert.equal(await c.offerDownloadedCopy('recomp', 'game-file', {}), false);
  assert.deepEqual(calls.ask, []);
  assert.deepEqual(calls.setupInput, []);
});

test('a core error asking for a downloaded copy shows no offer and never throws', async () => {
  const su = { inputs: [{ id: 'game-file', role: 'game', active: true }] };
  const { c, calls } = downloadedCopyContext({ su, copy: downloadedCopy, hits: [], picked: useIt, failCopy: true });
  assert.equal(await c.offerDownloadedCopy('recomp', 'game-file', {}), false);
  assert.deepEqual(calls.ask, []);
  assert.deepEqual(calls.setupInput, []);
});

test('a non-game input is not offered the downloaded copy', async () => {
  const su = { inputs: [{ id: 'game-file', role: 'game', active: true }, { id: 'key-1', role: 'key', active: true }] };
  const { c, calls } = downloadedCopyContext({ su, copy: downloadedCopy, hits: [], picked: useIt });
  assert.equal(await c.offerDownloadedCopy('recomp', 'key-1', {}), false);
  assert.deepEqual(calls.ask, []);
  assert.equal(calls.invoke.some((x) => x.cmd === 'source_copy_for'), false);
});

// Which copy to download (pickSourceOption): the core's recommendation wins; without one, the
// most sites, then the smallest known size, then the first listed.
function pickContext() {
  const c = context();
  vm.runInContext(topFn('pickSourceOption'), c);
  return c;
}

test('the recommended option wins even with fewer sites', () => {
  const c = pickContext();
  const opts = [
    { index: 0, sites: 9, hosts: [{ host: 'many.example' }] },
    { index: 1, sites: 1, recommended: true, hosts: [{ host: 'best.example' }] },
    { index: 2, sites: 5, hosts: [{ host: 'other.example' }] },
  ];
  assert.equal(c.pickSourceOption(opts), opts[1]);
});

test('without a recommendation, the option on the most sites wins', () => {
  const c = pickContext();
  const opts = [
    { index: 0, sites: 2 },
    { index: 1, sites: 5 },
    { index: 2, sites: 3 },
  ];
  assert.equal(c.pickSourceOption(opts), opts[1]);
});

test('without sites, the host count is the fallback', () => {
  const c = pickContext();
  const opts = [
    { index: 0, hosts: [{ host: 'a.example' }] },
    { index: 1, hosts: [{ host: 'a.example' }, { host: 'b.example' }] },
  ];
  assert.equal(c.pickSourceOption(opts), opts[1]);
});

test('on equal sites, the smallest known size wins', () => {
  const c = pickContext();
  const opts = [
    { index: 0, sites: 2, sizeBytes: 900 },
    { index: 1, sites: 2, sizeBytes: 100 },
    { index: 2, sites: 2, sizeBytes: 500 },
  ];
  assert.equal(c.pickSourceOption(opts), opts[1]);
});

test('on equal sites, a known size beats an unknown one', () => {
  const c = pickContext();
  const opts = [
    { index: 0, sites: 2, sizeBytes: null },
    { index: 1, sites: 2, sizeBytes: 100 },
  ];
  assert.equal(c.pickSourceOption(opts), opts[1]);
});

test('on equal sites, an unknown size does not beat a known one', () => {
  const c = pickContext();
  const opts = [
    { index: 0, sites: 2, sizeBytes: 100 },
    { index: 1, sites: 2, sizeBytes: null },
  ];
  assert.equal(c.pickSourceOption(opts), opts[0]);
});

test('a perfect tie keeps the first option', () => {
  const c = pickContext();
  const opts = [
    { index: 0, sites: 2, sizeBytes: 100 },
    { index: 1, sites: 2, sizeBytes: 100 },
  ];
  assert.equal(c.pickSourceOption(opts), opts[0]);
});

test('no options picks nothing', () => {
  const c = pickContext();
  assert.equal(c.pickSourceOption([]), null);
  assert.equal(c.pickSourceOption(null), null);
  assert.equal(c.pickSourceOption(undefined), null);
});

function installContext(opts) {
  const calls = { invoke: [], toast: [], dlArgs: [] };
  const c = context({
    invoke: async (cmd, args) => {
      calls.invoke.push({ cmd, args });
      if (cmd === 'source_options') return opts;
      return null;
    },
    toast: (text, bad) => { calls.toast.push({ text, bad }); },
    fail: () => {},
    dlArgs: (id, args) => { calls.dlArgs.push({ id, args }); },
    srcTwinReset: () => {},
    render: () => {},
    window: {},
    buildsAfterUpdate: () => false,
  });
  vm.runInContext(topFn('pickSourceOption') + topFn('srcHostLabel') + topFn('sourceInstallArgs') + topFn('enqueueDl') + topFn('applyDlQueue') + topFn('startSourceInstall') + topFn('resumeDl'), c);
  return { c, calls };
}

test('startSourceInstall downloads the recommended option and says where from', async () => {
  const opts = [
    { index: 0, sites: 9, hosts: [{ host: 'many.example', links: 5 }] },
    { index: 1, sites: 1, recommended: true, hosts: [{ host: 'best.example' }] },
  ];
  const { c, calls } = installContext(opts);
  await c.startSourceInstall('src-1');
  assert.deepEqual(calls.toast, [{ text: 'Downloading from best.example.', bad: undefined }]);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.dlArgs)), [{ id: 'src-1', args: { id: 'src-1', srcOption: 1 } }]);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.invoke.filter((x) => x.cmd === 'install_source'))), [{ cmd: 'install_source', args: { id: 'src-1', option: 1, waitsBuild: false, group: null } }]);
  // The window shows no job of its own: the core's queue (dlqueue) is what draws it waiting.
  c.applyDlQueue({ jobs: [{ id: 'src-1', kind: 'source' }] });
  assert.equal(c.S.jobs['src-1'].phase, 'queued');
  assert.equal(c.S.jobs['src-1'].held, true);
});

test('startSourceInstall with a chosen host downloads that option from that host and remembers it', async () => {
  const opts = [
    { index: 0, sites: 9, hosts: [{ host: 'many.example', links: 5 }] },
    { index: 1, sites: 2, recommended: true, hosts: [{ host: 'gofile.io', links: 2 }, { host: 'pixeldrain.com', links: 1 }] },
  ];
  const { c, calls } = installContext(opts);
  await c.startSourceInstall('src-1', 'recomp-1', 'pixeldrain.com');
  assert.deepEqual(calls.toast, [{ text: 'Downloading from pixeldrain.com.', bad: undefined }]);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.dlArgs)), [{ id: 'src-1', args: { id: 'src-1', srcOption: 1, srcHost: 'pixeldrain.com' } }]);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.invoke.filter((x) => x.cmd === 'install_source'))), [{ cmd: 'install_source', args: { id: 'src-1', option: 1, host: 'pixeldrain.com', waitsBuild: false, group: 'recomp-1' } }]);
});

test('startSourceInstall says Torrent, not the torrent hash, when a torrent was chosen', async () => {
  const hash = 'torrent:0123456789abcdef0123456789abcdef01234567';
  const opts = [{ index: 0, sites: 1, recommended: true, hosts: [{ host: hash, links: 1 }] }];
  const { c, calls } = installContext(opts);
  await c.startSourceInstall('src-1', 'recomp-1', hash);
  assert.deepEqual(calls.toast, [{ text: 'Downloading from Torrent.', bad: undefined }]);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.invoke.filter((x) => x.cmd === 'install_source'))), [{ cmd: 'install_source', args: { id: 'src-1', option: 0, host: hash, waitsBuild: false, group: 'recomp-1' } }]);
});

test('resumeDl passes the host saved in dlArgs back to install_source', async () => {
  const { c, calls } = installContext([]);
  c.S.dlArgs = { 'src-1': { id: 'src-1', srcOption: 1, srcHost: 'pixeldrain.com' } };
  c.S.paused = { 'src-1': { id: 'src-1' } };
  await c.resumeDl('src-1');
  assert.deepEqual(JSON.parse(JSON.stringify(calls.invoke.filter((x) => x.cmd === 'install_source'))), [{ cmd: 'install_source', args: { id: 'src-1', option: 1, host: 'pixeldrain.com', waitsBuild: false, group: null } }]);
});

test('resumeDl without a saved host passes only the option, as before', async () => {
  const { c, calls } = installContext([]);
  c.S.dlArgs = { 'src-1': { id: 'src-1', srcOption: 1 } };
  c.S.paused = { 'src-1': { id: 'src-1' } };
  await c.resumeDl('src-1');
  assert.deepEqual(JSON.parse(JSON.stringify(calls.invoke.filter((x) => x.cmd === 'install_source'))), [{ cmd: 'install_source', args: { id: 'src-1', option: 1, waitsBuild: false, group: null } }]);
});

test('startSourceInstall with no options says so and downloads nothing', async () => {
  const { c, calls } = installContext([]);
  await c.startSourceInstall('src-1');
  assert.deepEqual(calls.toast, [{ text: 'That game has no download left.', bad: true }]);
  assert.deepEqual(calls.dlArgs, []);
  assert.equal(calls.invoke.some((x) => x.cmd === 'install_source'), false);
});

// The Download chain after the copy (chainConfigureCopy / chainAfterCopy / chainOnCopyEnd):
// the copy is verified by the core, configured as its level allows, then the recomp starts.
function chainContext({ verify, hits = [], picked = 'use', su = null, failSetup = false } = {}) {
  const calls = { invoke: [], ask: [], toasts: [], installs: [], order: [] };
  const c = context({
    byId: () => ({ id: 'recomp', name: "Hell's Gate" }),
    invoke: async (cmd, args) => {
      calls.invoke.push({ cmd, args });
      calls.order.push(cmd);
      if (cmd === 'verify_source_copy') { if (verify === 'throw') throw new Error('no core'); return verify; }
      if (cmd === 'source_copy_for') return { id: 'src-1', name: 'Def Jam Vendetta (PS2)', level: verify && verify.level, source: 'One' };
      if (cmd === 'source_match') return hits;
      if (cmd === 'source_setup') { if (failSetup) throw new Error('setup refused'); return null; }
      if (cmd === 'setup_input_set') return null;
      if (cmd === 'game_setup') return su;
      return null;
    },
    ask: async (title, text, buttons) => { calls.ask.push({ title, text, buttons }); calls.order.push('ask'); return picked; },
    toast: (text, bad) => { calls.toasts.push({ text, bad }); },
    fail: (e) => { calls.order.push('fail:' + (e && e.message)); },
    refreshState: async () => {},
    startInstall: async (id) => { calls.installs.push(id); calls.order.push('startInstall'); },
  });
  c.S.setup = su ? { recomp: su } : {};
  vm.runInContext(topFn('sourceCopyFor') + topFn('applyDownloadedCopy') + topFn('offerDownloadedCopy') + topFn('twinChainRecomp') + topFn('abortTwinChain') + topFn('chainConfigureCopy') + topFn('chainAfterCopy') + topFn('chainOnCopyEnd'), c);
  return { c, calls };
}

const chainSu = { inputs: [{ id: 'game-file', role: 'game', active: true }] };
const chainHit = { recomp: 'recomp', input: 'game-file', file: '/games/defjam.iso', level: 'verified' };
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); };

test('a verified copy in the chain is configured without another question', async () => {
  const { c, calls } = chainContext({ verify: { ok: true, recomp: 'recomp', level: 'verified' }, hits: [chainHit], su: chainSu });
  assert.equal(await c.chainConfigureCopy('recomp', 'src-1'), true);
  assert.deepEqual(calls.ask, []);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.invoke.filter((x) => x.cmd === 'source_setup').map((x) => x.args))), [{ recomp: 'recomp', input: 'game-file', file: '/games/defjam.iso' }]);
});

test('a metadata copy in the chain still goes through the downloaded-copy confirmation', async () => {
  const { c, calls } = chainContext({ verify: { ok: true, recomp: 'recomp', level: 'metadata' }, hits: [{ ...chainHit, level: 'metadata' }], su: chainSu, picked: 'use' });
  assert.equal(await c.chainConfigureCopy('recomp', 'src-1'), true);
  assert.equal(calls.ask.length, 1);
  assert.equal(calls.ask[0].title, 'Use Your Downloaded Copy?');
  assert.equal(calls.invoke.some((x) => x.cmd === 'setup_input_set'), true);
  assert.ok(calls.order.indexOf('ask') < calls.order.indexOf('setup_input_set'));
});

test('declining the metadata confirmation in the chain configures nothing', async () => {
  const { c, calls } = chainContext({ verify: { ok: true, recomp: 'recomp', level: 'metadata' }, hits: [{ ...chainHit, level: 'metadata' }], su: chainSu, picked: 'pick' });
  assert.equal(await c.chainConfigureCopy('recomp', 'src-1'), false);
  assert.equal(calls.invoke.some((x) => x.cmd === 'setup_input_set'), false);
  assert.equal(calls.invoke.some((x) => x.cmd === 'source_setup'), false);
});

test('when verification is unavailable the recomp still installs (no false success, no block)', async () => {
  const { c, calls } = chainContext({ verify: 'throw', su: chainSu });
  c.S.twinChain = { recomp: { sourceId: 'src-1' } };
  await c.chainAfterCopy('src-1', 'recomp');
  assert.deepEqual(calls.installs, ['recomp']);
  assert.equal(c.S.twinChain.recomp, undefined);
});

test('a finished copy (done) verifies, then starts the recomp: only the copy ran before', async () => {
  const { c, calls } = chainContext({ verify: { ok: true, recomp: 'recomp', level: 'verified' }, hits: [chainHit], su: chainSu });
  c.S.twinChain = { recomp: { sourceId: 'src-1' } };
  assert.equal(c.chainOnCopyEnd({ id: 'src-1', phase: 'done' }), true);
  assert.deepEqual(calls.installs, []);
  await flush();
  assert.deepEqual(calls.installs, ['recomp']);
  assert.ok(calls.order.indexOf('verify_source_copy') < calls.order.indexOf('startInstall'));
  assert.equal(c.S.twinChain.recomp, undefined);
});

test('a cancelled copy ends the chain: the recomp does not start, and it is said', async () => {
  const { c, calls } = chainContext({ verify: { ok: true, recomp: 'recomp', level: 'verified' }, su: chainSu });
  c.S.twinChain = { recomp: { sourceId: 'src-1' } };
  assert.equal(c.chainOnCopyEnd({ id: 'src-1', phase: 'cancelled' }), true);
  await flush();
  assert.deepEqual(calls.installs, []);
  assert.equal(c.S.twinChain.recomp, undefined);
  assert.match(calls.toasts[0].text, /original game download was cancelled.*was not installed/);
});

test('a paused copy keeps its chain, and the resume that finishes it starts the recomp', async () => {
  const { c, calls } = chainContext({ verify: 'throw', su: chainSu });
  c.S.twinChain = { recomp: { sourceId: 'src-1' } };
  assert.equal(c.chainOnCopyEnd({ id: 'src-1', phase: 'paused' }), true);
  await flush();
  assert.deepEqual(calls.installs, []);
  assert.deepEqual(JSON.parse(JSON.stringify(c.S.twinChain)), { recomp: { sourceId: 'src-1' } });
  assert.equal(c.chainOnCopyEnd({ id: 'src-1', phase: 'done' }), true);
  await flush();
  assert.deepEqual(calls.installs, ['recomp']);
});

test('a copy that is not in a chain is left to the usual end handling', async () => {
  const { c, calls } = chainContext({ verify: { ok: true, recomp: 'recomp', level: 'verified' }, su: chainSu });
  assert.equal(c.chainOnCopyEnd({ id: 'other', phase: 'done' }), false);
  await flush();
  assert.deepEqual(calls.installs, []);
});

// The game's main button (actions): with copies known, Download (dl-game) replaces Install
// on the game's own page only; every other state and surface keeps its button.
function actionsContext({ twins = [], saved = true, library = {}, jobs = {}, paused = {}, twinChain = undefined, wantN = 0 } = {}) {
  const S = {
    running: new Set(), uninstalling: new Set(), setupJobs: {}, jobs, paused, library,
    updates: {}, setup: {}, settings: { ui: {} }, os: 'linux',
  };
  if (twinChain) S.twinChain = twinChain;
  const c = context({
    S,
    forOS: () => true,
    parentId: (id) => id,
    isSaved: () => saved,
    turnkey: () => false,
    needsSetup: () => false,
    canSetUpAgain: () => false,
    newPrepOpts: () => [],
    wantTag: (n) => (n ? `[${n}]` : ''),
    wantCount: () => wantN,
    canPause: (id) => !!S.jobs[id] && !S.jobs[id].held,
    easyNotReady: () => false,
    isServer: () => false,
    otherInstalled: () => [],
    withBuildLine: (a, size, html) => html,
    segSpeakId: (id) => (twinChain && twinChain[id] ? twinChain[id].sourceId : id),
    progress: () => '[progress]',
    tn: (n, one, many) => (n === 1 ? one : many.replace('{n}', n)),
    MORE: '[more]', DOWN: '[down]', PLAY: '[play]', PAUSE: '[pause]', XS: '[x]', PLUS: '[plus]',
    DISC_S: '[disc]', FOLDER_OPEN: '[folder]', WRENCH: '[wrench]',
    SAVE_ICON: () => '[heart]',
  });
  const code = 'const SRC_TWIN = { rev: 0, sig: \'\', map: { recomp: ' + JSON.stringify(twins) + ' }, asked: {} };\n'
    + app.match(/^const srcTwinsKnown = .*$/m)[0] + '\n'
    + topConst('segJobOf') + topFn('status') + topFn('actions');
  vm.runInContext(code, c);
  return c;
}

test('with copies in the sources the game page main button is Download (dl-game), with its size', () => {
  const c = actionsContext({ twins: [{ id: 'src-1', name: 'X', score: 100 }] });
  const html = c.actions({ id: 'recomp', name: "Hell's Gate", size: '850 MB' }, 'big', { want: true });
  assert.match(html, /data-act="dl-game" data-id="recomp"/);
  assert.match(html, />\[down\]Download · 850 MB</);
  assert.doesNotMatch(html, /data-act="install"/);
});

test('not saved yet, with copies in the sources, the game page main button is already Download', () => {
  const c = actionsContext({ twins: [{ id: 'src-1', name: 'X', score: 100 }], saved: false });
  const html = c.actions({ id: 'recomp', name: "Hell's Gate", size: '850 MB' }, 'big', { want: true });
  assert.match(html, /data-act="dl-game" data-id="recomp"/);
  assert.match(html, />\[down\]Download · 850 MB</);
  assert.doesNotMatch(html, /data-act="addlib"/);
  assert.doesNotMatch(html, /data-act="install"/);
});

test('not saved yet, the Download button keeps the wants tag Add to Library carried', () => {
  const c = actionsContext({ twins: [{ id: 'src-1', name: 'X', score: 100 }], saved: false, wantN: 7 });
  const html = c.actions({ id: 'recomp', name: "Hell's Gate", size: '850 MB' }, 'big', { want: true });
  assert.match(html, />\[down\]Download · 850 MB\[7\]</);
  assert.doesNotMatch(html, /data-act="addlib"/);
});

test('saved, the Download button carries no wants tag, as before', () => {
  const c = actionsContext({ twins: [{ id: 'src-1', name: 'X', score: 100 }], saved: true, wantN: 7 });
  const html = c.actions({ id: 'recomp', name: "Hell's Gate", size: '850 MB' }, 'big', { want: true });
  assert.match(html, /data-act="dl-game" data-id="recomp"/);
  assert.match(html, />\[down\]Download · 850 MB</);
  assert.doesNotMatch(html, /\[7\]/);
});

test('not saved and without copies, the game page main button is still Add to Library', () => {
  const c = actionsContext({ saved: false, wantN: 7 });
  const html = c.actions({ id: 'recomp', name: "Hell's Gate" }, 'big', { want: true });
  assert.match(html, /data-act="addlib" data-id="recomp"/);
  assert.match(html, /Add to Library\[7\]/);
  assert.doesNotMatch(html, /data-act="dl-game"/);
  assert.doesNotMatch(html, /data-act="install"/);
});

test('without copies the game page main button is the usual Install', () => {
  const c = actionsContext({});
  const html = c.actions({ id: 'recomp', name: "Hell's Gate" }, 'big', { want: true });
  assert.match(html, /data-act="install" data-id="recomp"/);
  assert.match(html, />\[down\]Install</);
  assert.doesNotMatch(html, /data-act="dl-game"/);
});

test('off the game page (no want), copies do not divert Install', () => {
  const c = actionsContext({ twins: [{ id: 'src-1', name: 'X', score: 100 }] });
  const html = c.actions({ id: 'recomp', name: "Hell's Gate" }, 'big');
  assert.match(html, /data-act="install" data-id="recomp"/);
  assert.doesNotMatch(html, /data-act="dl-game"/);
});

test('a source game page keeps its direct Install', () => {
  const c = actionsContext({ twins: [{ id: 'src-1', name: 'X', score: 100 }] });
  const html = c.actions({ id: 'recomp', name: 'Some Copy', source: 'One' }, 'big', { want: true });
  assert.match(html, /data-act="install"/);
  assert.doesNotMatch(html, /data-act="dl-game"/);
});

test('installed and update states keep Play and Update, chain or not', () => {
  const installed = actionsContext({ twins: [{ id: 'src-1', name: 'X', score: 100 }], library: { recomp: { tag: 'v1' } } });
  assert.match(installed.actions({ id: 'recomp', name: "Hell's Gate" }, 'big', { want: true }), /data-act="play"/);
  const updating = actionsContext({ library: { recomp: { tag: 'v1' } } });
  updating.S.updates = { recomp: 'v2' };
  const html = updating.actions({ id: 'recomp', name: "Hell's Gate" }, 'big', { want: true });
  assert.match(html, /data-act="install"[^>]*>\[down\]Update/);
  assert.doesNotMatch(html, /dl-game/);
});

test('while the chain copy downloads, the page is busy and its pause/cancel act on the copy', () => {
  const c = actionsContext({
    twins: [{ id: 'src-1', name: 'X', score: 100 }],
    jobs: { 'src-1': { id: 'src-1', phase: 'download', done: 1, total: 4 } },
    twinChain: { recomp: { sourceId: 'src-1' } },
  });
  const html = c.actions({ id: 'recomp', name: "Hell's Gate" }, 'big', { want: true });
  assert.match(html, /data-act="dl-pause" data-id="src-1"/);
  assert.match(html, /data-act="cancel" data-id="src-1"/);
});

test('while the chain copy is paused, the page resume acts on the copy', () => {
  const c = actionsContext({
    paused: { 'src-1': { id: 'src-1', phase: 'paused', done: 1, total: 4 } },
    twinChain: { recomp: { sourceId: 'src-1' } },
  });
  const html = c.actions({ id: 'recomp', name: "Hell's Gate" }, 'big', { want: true });
  assert.match(html, /data-act="dl-resume" data-id="src-1"/);
  assert.match(html, /data-act="cancel" data-id="src-1"/);
});

// Big Picture mirrors the game page's main button (mainButton in tv.js): the same Download
// condition, saved or not, and the same wants tag kept on the not-saved game.
const tvSrc = fs.readFileSync(path.join(__dirname, '../ui/tv.js'), 'utf8');

function tvActionsContext({ twins = [], saved = true, wantN = 0 } = {}) {
  const c = context({
    status: () => 'get',
    parentId: (id) => id,
    isSaved: () => saved,
    turnkey: () => false,
    wantTag: (n) => (n ? `[${n}]` : ''),
    wantCount: () => wantN,
    srcTwinsKnown: () => twins,
    btn: (key, act, label) => `[btn ${act} ${label}]`,
  });
  vm.runInContext(tvSrc.match(/function mainButton\(a, key, want = false\) \{[^]*?\n  \}/)[0], c);
  return c;
}

test('Big Picture: not saved yet, with copies known, the main button is already Download', () => {
  const c = tvActionsContext({ twins: [{ id: 'src-1', name: 'X', score: 100 }], saved: false, wantN: 7 });
  const html = c.mainButton({ id: 'recomp', name: "Hell's Gate", size: '850 MB' }, 'k', true);
  assert.equal(html, '[btn dlgame Download · 850 MB[7]]');
});

test('Big Picture: not saved and without copies, the main button is still Add to Library', () => {
  const c = tvActionsContext({ saved: false, wantN: 7 });
  const html = c.mainButton({ id: 'recomp', name: "Hell's Gate" }, 'k', true);
  assert.equal(html, '[btn addlib Add to Library[7]]');
});
