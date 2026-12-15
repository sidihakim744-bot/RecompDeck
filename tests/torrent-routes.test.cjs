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
const tn = (n, one, many) => (n === 1 ? one : many.replace('{n}', n));
const esc = (x) => String(x ?? '');

// --- The chooser's hosts step (downloadGame), with the core's answers stubbed ---

const HASH = '0123456789abcdef0123456789abcdef01234567';
function chooserContext({ debridService, picked }) {
  const calls = { ask: [], started: [], installs: [] };
  const recomp = { id: 'recomp', name: "Hell's Gate", game: "Dante's Inferno" };
  const c = vm.createContext({
    S: { library: {}, jobs: {}, settings: { ui: {} } },
    t, tf, esc,
    byId: (id) => (id === recomp.id ? recomp : null),
    parentId: (id) => id,
    originName: (code) => code || '',
    CONSOLE_COLORS: {},
    fmtB: String,
    invoke: async (cmd, args) => {
      if (cmd === 'source_candidates') return [{ id: 'a', name: 'Dantes Inferno', source: 'One', score: 100 }];
      if (cmd === 'source_options') return [{
        index: 0, sites: 2, recommended: true, debridService, fileSize: '700 MB',
        hosts: [
          { host: `torrent:${HASH}`, state: 'torrent', torrent: true, available: true, links: 1, recommended: true },
          { host: 'pixeldrain.com', available: true, links: 1 },
        ],
      }];
      return null;
    },
    ask: async (title, text, buttons) => {
      calls.ask.push(buttons);
      return typeof picked === 'function' ? picked(buttons, calls.ask.length) : picked;
    },
    startSourceInstall: async (id, recompId, hostOpt, torrentNative, torrentLimitKbps) => { calls.started.push([id, recompId, hostOpt, torrentNative, torrentLimitKbps]); c.S.jobs[id] = { id, phase: 'prepare' }; },
    startInstall: async (id) => { calls.installs.push(id); },
    toast: () => {},
  });
  vm.runInContext(topFn('pickSourceOption') + topFn('srcHostLabel') + topFn('srcHostIsTorrent') + topConst('DL_LIMIT_PRESETS') + topConst('srcConsoleName') + topConst('srcConsoleBadge') + topFn('sourceCandidates') + topFn('downloadGame'), c);
  return { c, calls };
}

const pickCopyThen = (second) => (buttons, n) => (n === 1 ? buttons[0].v : second(buttons));

test('a torrent host with a debrid service offers both roads: via the service, and the built-in engine', async () => {
  const { c, calls } = chooserContext({ debridService: 'Real-Debrid', picked: pickCopyThen(() => null) });
  await c.downloadGame('recomp');
  const hosts = calls.ask[1];
  const labels = hosts.filter((b) => b.label).map((b) => b.label);
  assert.deepEqual(JSON.parse(JSON.stringify(labels)), ['Torrent', 'RecompDeck Torrent (built-in)', 'pixeldrain.com', 'Back', 'Cancel']);
  // The service's road keeps the host's own row, with the service named in its line.
  assert.match(hosts[1].sub, /Via Real-Debrid/);
  assert.deepEqual(JSON.parse(JSON.stringify(hosts[1].v)), { host: `torrent:${HASH}` });
  // The built-in road is its own pick on the same torrent.
  assert.equal(hosts[2].label, 'RecompDeck Torrent (built-in)');
  assert.deepEqual(JSON.parse(JSON.stringify(hosts[2].v)), { host: `torrent:${HASH}`, torrentNative: true });
});

test('without a debrid service a torrent host keeps its single row', async () => {
  const { c, calls } = chooserContext({ debridService: '', picked: pickCopyThen(() => null) });
  await c.downloadGame('recomp');
  const labels = calls.ask[1].filter((b) => b.label).map((b) => b.label);
  assert.deepEqual(JSON.parse(JSON.stringify(labels)), ['Torrent', 'pixeldrain.com', 'Back', 'Cancel']);
});

// The chooser's three picks: the copy, then its host, then (torrents only) this download's
// own speed limit — `limit` answers that third step.
const pickHostThenLimit = (hostPick, limit) => (buttons, n) => (n === 1 ? buttons[0].v : n === 2 ? hostPick(buttons) : limit(buttons));

test('picking the built-in road starts the copy with the native engine forced', async () => {
  const { c, calls } = chooserContext({
    debridService: 'Real-Debrid',
    picked: pickHostThenLimit((buttons) => buttons.find((b) => b.v && b.v.torrentNative).v, (buttons) => buttons.find((b) => b.v === 0).v),
  });
  await c.downloadGame('recomp');
  assert.deepEqual(calls.started, [['a', 'recomp', `torrent:${HASH}`, true, 0]]);
});

test('picking the service road starts the copy without forcing the native engine', async () => {
  const { c, calls } = chooserContext({
    debridService: 'Real-Debrid',
    picked: pickHostThenLimit((buttons) => buttons.find((b) => b.v && b.v.host && !b.v.torrentNative).v, (buttons) => buttons.find((b) => b.v === 0).v),
  });
  await c.downloadGame('recomp');
  assert.deepEqual(calls.started, [['a', 'recomp', `torrent:${HASH}`, false, 0]]);
});

test('a torrent pick asks this download\'s own speed limit, and Low reaches the start', async () => {
  const { c, calls } = chooserContext({
    debridService: 'Real-Debrid',
    picked: pickHostThenLimit((buttons) => buttons.find((b) => b.v && b.v.torrentNative).v, (buttons) => buttons.find((b) => b.v === 512).v),
  });
  await c.downloadGame('recomp');
  assert.equal(calls.ask.length, 3);
  const limits = calls.ask[2].filter((b) => b.label).map((b) => b.label);
  assert.deepEqual(JSON.parse(JSON.stringify(limits)), ['Smart', 'Balanced', 'Low', 'Cancel']);
  assert.deepEqual(calls.started, [['a', 'recomp', `torrent:${HASH}`, true, 512]]);
});

test('cancelling the torrent limit step starts nothing', async () => {
  const { c, calls } = chooserContext({
    debridService: 'Real-Debrid',
    picked: pickHostThenLimit((buttons) => buttons.find((b) => b.v && b.v.torrentNative).v, () => null),
  });
  await c.downloadGame('recomp');
  assert.equal(calls.ask.length, 3);
  assert.deepEqual(calls.started, []);
});

test('a non-torrent host pick asks no torrent limit', async () => {
  const { c, calls } = chooserContext({
    debridService: 'Real-Debrid',
    picked: pickCopyThen((buttons) => buttons.find((b) => b.v && b.v.host === 'pixeldrain.com').v),
  });
  await c.downloadGame('recomp');
  assert.equal(calls.ask.length, 2);
  assert.deepEqual(calls.started, [['a', 'recomp', 'pixeldrain.com', false, 0]]);
});

// --- startSourceInstall / resumeDl: what reaches install_source, and what Resume keeps ---

function installContext() {
  const calls = { invoke: [] };
  const c = vm.createContext({
    S: { jobs: {}, paused: {}, dlArgs: {}, settings: { ui: {} } },
    t, tf, esc,
    invoke: async (cmd, args) => {
      calls.invoke.push({ cmd, args });
      if (cmd === 'source_options') return [{ index: 0, sites: 1, hosts: [{ host: 'h.example' }] }];
      return null;
    },
    srcTwinReset: () => {},
    render: () => {},
    fail: (e) => { throw e; },
    toast: () => {},
    fmtB: String,
    buildsAfterUpdate: () => false,
    calls,
  });
  vm.runInContext(topFn('pickSourceOption') + topFn('srcHostLabel') + topFn('dlArgs') + topFn('sourceInstallArgs') + topFn('enqueueDl') + topFn('startSourceInstall') + topFn('resumeDl'), c);
  return { c, calls };
}

test('the built-in pick reaches install_source as torrentNative and Resume keeps it', async () => {
  const { c, calls } = installContext();
  await c.startSourceInstall('src1', 'recomp', `torrent:${HASH}`, true);
  const started = calls.invoke.find((x) => x.cmd === 'install_source');
  assert.deepEqual(JSON.parse(JSON.stringify(started.args)), { id: 'src1', option: 0, host: `torrent:${HASH}`, torrentNative: true, waitsBuild: false, group: 'recomp' });
  assert.equal(c.S.dlArgs.src1.srcTorrentNative, true);

  calls.invoke.length = 0;
  c.S.jobs = {};
  c.resumeDl('src1');
  const resumed = calls.invoke.find((x) => x.cmd === 'install_source');
  assert.deepEqual(JSON.parse(JSON.stringify(resumed.args)), { id: 'src1', option: 0, host: `torrent:${HASH}`, torrentNative: true, waitsBuild: false, group: null });
});

test('a plain host pick reaches install_source with no torrentNative at all', async () => {
  const { c, calls } = installContext();
  await c.startSourceInstall('src1', 'recomp', 'h.example');
  const started = calls.invoke.find((x) => x.cmd === 'install_source');
  assert.deepEqual(JSON.parse(JSON.stringify(started.args)), { id: 'src1', option: 0, host: 'h.example', waitsBuild: false, group: 'recomp' });
  assert.equal('srcTorrentNative' in c.S.dlArgs.src1, false);
});

test('a per-torrent limit reaches install_source and Resume keeps it', async () => {
  const { c, calls } = installContext();
  await c.startSourceInstall('src1', 'recomp', `torrent:${HASH}`, true, 512);
  const started = calls.invoke.find((x) => x.cmd === 'install_source');
  assert.deepEqual(JSON.parse(JSON.stringify(started.args)), { id: 'src1', option: 0, host: `torrent:${HASH}`, torrentNative: true, torrentLimitKbps: 512, waitsBuild: false, group: 'recomp' });
  assert.equal(c.S.dlArgs.src1.srcTorrentLimitKbps, 512);

  calls.invoke.length = 0;
  c.S.jobs = {};
  c.resumeDl('src1');
  const resumed = calls.invoke.find((x) => x.cmd === 'install_source');
  assert.deepEqual(JSON.parse(JSON.stringify(resumed.args)), { id: 'src1', option: 0, host: `torrent:${HASH}`, torrentNative: true, torrentLimitKbps: 512, waitsBuild: false, group: null });
});

test('no per-torrent limit pick reaches install_source with no torrentLimitKbps at all', async () => {
  const { c, calls } = installContext();
  await c.startSourceInstall('src1', 'recomp', `torrent:${HASH}`, true, 0);
  const started = calls.invoke.find((x) => x.cmd === 'install_source');
  assert.equal('torrentLimitKbps' in started.args, false);
  assert.equal('srcTorrentLimitKbps' in c.S.dlArgs.src1, false);
});

// --- Downloads: a native torrent job is badged, a plain job is not ---

function downloadsContext(job) {
  const c = vm.createContext({
    S: {
      jobs: job ? { g1: job } : {}, paused: {}, recent: [], updates: {}, library: {},
      dlHist: [], settings: { ui: {} }, building: null, buildQ: [], setupJobs: {}, queue: [], queueBlocked: false, twinOf: {}, dlArgs: {},
    },
    t, tf, tn, esc,
    byId: (id) => ({ id, name: 'Game ' + id }),
    thumbOf: String,
    pic: (src) => `<img src="${src}">`,
    plugMan: () => null,
    plugIcon: () => '',
    PUZZLE: '', XS: 'x', OPEN_I: '', INFO_I: '', DOWN: '', BUILT_TIP: '', BUILT_I: '',
    scanPill: () => '',
    srcTwinId: () => '',
    progress: () => '',
    dlTitle: () => 'Downloading',
    buildsNow: () => [],
    updateBuildDue: () => false,
    latestPerGame: (h) => h,
    dayOf: () => 'today',
    didWhat: () => 'Installed',
    clockOf: () => '10:00',
    fmtB: String,
    took: (n) => n + 's',
    checkAllBtn: () => '',
  });
  const src = [
    topConst('DLSPD'), topConst('took'), 'globalThis.DLSPD = DLSPD;',
    topConst('pct'), topFn('unpackStep'), topFn('progLabel'), topFn('jobTorrentNative'), topFn('btLine'), topFn('btPeersHtml'), topFn('dlTarget'),
    topFn('withNewVer'), topFn('dlLine'), topConst('segJobOf'), topConst('segAnchorOf'), topFn('segSpeakId'), topConst('canPause'),
    topFn('pageDownloads'),
  ].join('\n');
  vm.runInContext(src, c);
  return c;
}

test('Downloads badges a job the core reported as a native torrent download', () => {
  const c = downloadsContext({ id: 'g1', phase: 'download', done: 5, total: 10, torrentNative: true });
  const html = c.pageDownloads();
  assert.match(html, /<span class="scan-pill">RecompDeck Torrent \(built-in\)<\/span>/);
});

test('Downloads badges a job the player picked for the built-in engine (its dlArgs)', () => {
  const c = downloadsContext({ id: 'g1', phase: 'download', done: 5, total: 10 });
  c.S.dlArgs = { g1: { id: 'g1', srcOption: 0, srcHost: `torrent:${HASH}`, srcTorrentNative: true } };
  assert.match(c.pageDownloads(), /RecompDeck Torrent \(built-in\)/);
});

test('Downloads does not badge a plain download', () => {
  const c = downloadsContext({ id: 'g1', phase: 'download', done: 5, total: 10 });
  assert.doesNotMatch(c.pageDownloads(), /RecompDeck Torrent/);
});

// --- Downloads: a native torrent job's second line, from the core's numbers ---

test('a native torrent job with the core numbers shows its peers, seeders and ETA under its line', () => {
  const c = downloadsContext({ id: 'g1', phase: 'download', done: 5, total: 10, torrentNative: true, live_peers: 3, live_seeders: 1, seen_peers: 9, eta_secs: 42 });
  const html = c.pageDownloads();
  assert.match(html, /<span class="dl-bt" data-dl-bt="g1">3 peers · 1 seeder · ETA 42 sec<\/span>/);
  assert.match(html, /RecompDeck Torrent \(built-in\)/);
});

test('a native torrent job with no numbers yet shows no second line', () => {
  const c = downloadsContext({ id: 'g1', phase: 'download', done: 5, total: 10, torrentNative: true, live_peers: 0, live_seeders: 0, eta_secs: null });
  const html = c.pageDownloads();
  assert.match(html, /<span class="dl-bt" data-dl-bt="g1" hidden><\/span>/);
  assert.doesNotMatch(html, /peers|seeders|ETA/);
});

test('a plain download never shows a second line even if numbers ride along', () => {
  const c = downloadsContext({ id: 'g1', phase: 'download', done: 5, total: 10, live_peers: 3, live_seeders: 2, eta_secs: 42 });
  assert.doesNotMatch(c.pageDownloads(), /peers|ETA/);
});

test('Downloads offers Peers on an active native torrent job carrying its infohash', () => {
  const c = downloadsContext({ id: 'g1', phase: 'download', done: 5, total: 10, torrentNative: true, bt_infohash: HASH });
  assert.match(c.pageDownloads(), /<button type="button" class="btn sm" data-act="dl-peers" data-id="g1">Peers<\/button>/);
});

test('Downloads offers no Peers button without an infohash, or on a plain download', () => {
  const noHash = downloadsContext({ id: 'g1', phase: 'download', done: 5, total: 10, torrentNative: true });
  assert.doesNotMatch(noHash.pageDownloads(), /dl-peers/);
  const plain = downloadsContext({ id: 'g1', phase: 'download', done: 5, total: 10, bt_infohash: HASH });
  assert.doesNotMatch(plain.pageDownloads(), /dl-peers/);
});

test('the peers panel lists each peer address, kind, client and bytes; none connected says so', () => {
  const c = downloadsContext(null);
  assert.match(c.btPeersHtml([{ addr: '1.2.3.4:6881', state: 'live', kind: 'tcp', client: 'qBittorrent', downloaded_bytes: 10, uploaded_bytes: 0 }]),
    /<b>1\.2\.3\.4:6881<\/b> · live · tcp · qBittorrent<br>10 down · 0 up/);
  assert.equal(c.btPeersHtml([]), '<p>No peers connected right now.</p>');
  assert.equal(c.btPeersHtml(null), '<p>No peers connected right now.</p>');
});

test("the row's ETA is the core's when it sent one, and the speed estimate only as a fallback", () => {
  const withCore = downloadsContext({ id: 'g1', phase: 'download', done: 5, total: 10, speed: 1, torrentNative: true, eta_secs: 42 });
  // The core estimate is on the second line (btLine); the main line says no other time left.
  assert.doesNotMatch(withCore.dlLine('g1'), /left/);
  assert.match(withCore.btLine('g1'), /ETA 42 sec/);

  const fallback = downloadsContext({ id: 'g1', phase: 'download', done: 0, total: 100, speed: 1, torrentNative: true });
  assert.match(fallback.dlLine('g1'), /left$/);
  assert.doesNotMatch(fallback.btLine('g1'), /ETA/);
});
