// Downloads' trust and integrity: a Recent row's provenance panel (where the file came from, its
// size against the release's, its hash, and how the download checked out), the mismatch warning,
// and the install history under it. The real pageDownloads and its helpers, with a stubbed core.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8');
const tv = fs.readFileSync(path.join(__dirname, '../ui/tv.js'), 'utf8');
const topFn = (name) => app.match(new RegExp(`^function ${name}\\([^]*?^}`, 'm'))[0];
const topConst = (name) => app.match(new RegExp(`^const ${name} = .*$`, 'm'))[0];
const topBlock = (name) => app.match(new RegExp(`^const ${name} = \\{[^]*?^\\};`, 'm'))[0];
const tvFn = (name) => tv.match(new RegExp(`^  (?:async )?function ${name}\\([^]*?^  }`, 'm'))[0];

const helpers = {
  curLocale: () => 'en-US',
  timeOpts: (o) => Object.assign({}, o, { hourCycle: 'h23' }),
  t: (s) => s,
  esc: (x) => String(x ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
  tf: (s, values) => s.replace(/\{(\w+)\}/g, (_, k) => values[k]),
  tn: (n, one, many) => (n === 1 ? one : many.replace('{n}', n)),
};
const at = (daysAgo, h, m) => {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, h, m).getTime() / 1000;
};

// The desktop Downloads page, drawn for real: the same harness the Downloads page tests use,
// with the provenance helpers added (the real ago, a clipboard that works).
function dlPage(hist, library, more = {}) {
  const c = vm.createContext({
    ...helpers,
    S: { jobs: {}, paused: {}, recent: [], updates: {}, library, dlHist: hist, instHist: more.instHist || [], settings: { ui: {} }, launcherUpd: null, building: null, buildQ: [], setupJobs: {}, ...(more.S || {}) },
    fmtB: String, byId: (id) => (id === 'lostodyssey' ? { id, name: 'Lost Odyssey', repo: 'freefrank/LostOdysseyRecomp' } : undefined), scanPill: () => '', pic: () => '', thumbOf: String, N_: (s) => s,
    pct: () => 0, DOWN: '', dlLine: (id) => `line of ${id}`, btLine: () => '', dlTarget: () => 'Update to v2', buildLine: () => 'Building the game · 3%', buildPct: () => 3,
    updateBuildDue: () => false, canCopyText: () => true,
  });
  c.copied = [];
  c.copyText = (s) => { c.copied.push(s); return Promise.resolve(true); };
  c.rendered = 0;
  c.render = () => { c.rendered += 1; };
  const ago = app.match(/^const ago = [^]*?^\};/m)[0];
  const consts = ['INFO_I', 'BUILT_I', 'BUILT_TIP', 'OPEN_I', 'CHEV_D', 'XS', 'when', 'clockOf', 'canPause', 'srcTwinId', 'segJobOf', 'segAnchorOf'].map(topConst).join('\n');
  const code = consts + '\n' + ago + '\n' + topFn('latestPerGame') + topFn('dayOf') + topFn('withNewVer') + topFn('didWhat') + topFn('unpackStep') + topFn('progLabel') + topFn('jobTorrentNative') + topFn('installSegments') + topFn('segChainOpts') + topFn('segSpeakId') + topFn('segWord') + topFn('segInnerHTML') + topFn('segTrackHTML') + topFn('progress') + topFn('buildsNow') + topFn('dlTitle') + topFn('dlFreeLine') + topFn('checkedAgo') + topFn('checkAllState') + topBlock('CHECK_ALL_P') + topConst('checkAllIcon') + topFn('checkAllBtn') + topFn('dlInfoToggle') + topFn('pageDownloads');
  vm.runInContext(code, c);
  return c;
}

const PROV = {
  id: 'lostodyssey', name: 'Lost Odyssey', tag: 'v1.1.0', from: '', when: at(0, 10, 1), update: false,
  url: 'https://github.com/freefrank/LostOdysseyRecomp/releases/download/v1.1.0/recomp-v1.1.0.zip',
  host: 'github.com', asset: 'recomp-v1.1.0.zip', size: 148, expected_size: 150,
  sha256: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0', integrity: 'verified',
};

test('a Recent row with provenance gets a chevron, and the panel stays shut until it is pressed', () => {
  const c = dlPage([PROV], {});
  const html = c.pageDownloads();
  assert.match(html, /class="dl-notes dl-info" data-act="dl-info" data-id="lostodyssey" data-when="/);
  assert.match(html, /aria-expanded="false"/);
  assert.doesNotMatch(html, /class="dl-prov"/);
  // Open: the row's key is the panel's, and the core's words are in it.
  c.S.dlInfo = { [`lostodyssey@${PROV.when}`]: true };
  const open = c.pageDownloads();
  assert.match(open, /class="dl-prov"/);
  assert.match(open, /<span>Host<\/span><span dir="ltr">github\.com<\/span>/);
  assert.match(open, new RegExp(`<span>Address</span><span dir="ltr">${PROV.url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</span>`));
  assert.match(open, /<span>File<\/span><span dir="ltr">recomp-v1\.1\.0\.zip<\/span>/);
  assert.match(open, /<span>Integrity<\/span><span class="tag complete">Verified<\/span>/);
});

test('the panel says the size against the release\'s when they differ, and the hash shortened with the full one on it', () => {
  const c = dlPage([PROV], {});
  c.S.dlInfo = { [`lostodyssey@${PROV.when}`]: true };
  const html = c.pageDownloads();
  assert.match(html, /<span>Size<\/span>Downloaded 148, expected 150/);
  assert.match(html, /<code class="dl-sha" title="a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0" dir="ltr">a1b2c3d4e5f6a7b8…<\/code>/);
  assert.match(html, /data-act="dl-sha" data-sha="a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0">Copy</);
});

test('a size that matches the release\'s adds no noise', () => {
  const c = dlPage([{ ...PROV, size: 150 }], {});
  c.S.dlInfo = { [`lostodyssey@${PROV.when}`]: true };
  assert.doesNotMatch(c.pageDownloads(), /<span>Size<\/span>/);
});

test('a mismatch is said on the row itself, and warned about inside', () => {
  const c = dlPage([{ ...PROV, integrity: 'mismatch' }], {});
  const shut = c.pageDownloads();
  assert.match(shut, /<span class="tag ended dl-mism">Mismatch<\/span>/);
  c.S.dlInfo = { [`lostodyssey@${PROV.when}`]: true };
  const open = c.pageDownloads();
  assert.match(open, /<p class="prov-warn">This download doesn&#39;t match its checksum\.<\/p>/);
  assert.doesNotMatch(open, /tag complete/);
});

test('an unverified download says so inside, and keeps the row clean', () => {
  const c = dlPage([{ ...PROV, integrity: 'unverified', sha256: '' }], {});
  const shut = c.pageDownloads();
  assert.doesNotMatch(shut, /dl-mism/);
  c.S.dlInfo = { [`lostodyssey@${PROV.when}`]: true };
  const open = c.pageDownloads();
  assert.match(open, /<span>Integrity<\/span><span class="tag">Not verified<\/span>/);
  assert.doesNotMatch(open, /dl-sha/);
});

test('a row without provenance fields stays clean: no chevron, no panel', () => {
  const html = dlPage([{ id: 'lostodyssey', name: 'Lost Odyssey', tag: 'v1.1.0', when: at(0, 10, 1), update: false }], {}).pageDownloads();
  assert.doesNotMatch(html, /dl-info/);
  assert.doesNotMatch(html, /dl-prov/);
});

test('provenance words are escaped like everything else', () => {
  const c = dlPage([{ ...PROV, host: 'exa"mple.com', asset: '<img src=x onerror=alert(1)>' }], {});
  c.S.dlInfo = { [`lostodyssey@${PROV.when}`]: true };
  const html = c.pageDownloads();
  assert.match(html, /exa&quot;mple\.com/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  // The tag is inert: what was said is escaped, never markup.
  assert.doesNotMatch(html, /<img src=x/);
});

test('the chevron opens and closes the panel, and redraws the page', () => {
  const c = dlPage([PROV], {});
  const el = { dataset: { id: 'lostodyssey', when: String(PROV.when) } };
  c.dlInfoToggle(el);
  assert.equal(c.S.dlInfo[`lostodyssey@${PROV.when}`], true);
  assert.equal(c.rendered, 1);
  c.dlInfoToggle(el);
  assert.equal(c.S.dlInfo[`lostodyssey@${PROV.when}`], undefined);
  assert.equal(c.rendered, 2);
});

test('copying the hash puts the whole one on the clipboard, and says so', async () => {
  const c = dlPage([PROV], {});
  const line = app.match(/^    case 'dl-sha': .*$/m)[0].replace(/^ *case 'dl-sha': /, '');
  const el = { dataset: { sha: PROV.sha256 } };
  const fn = new Function('el', 'copyText', 'toast', 't', `return (async () => { ${line} })();`);
  const toasts = [];
  await fn(el, c.copyText, (m, bad) => toasts.push({ m, bad }), (s) => s);
  assert.deepEqual(c.copied, [PROV.sha256]);
  assert.deepEqual(toasts, [{ m: 'Copied.', bad: false }]);
});

const INST = [
  { id: 'lostodyssey', name: 'Lost Odyssey', from_tag: 'v1.0.0', to_tag: 'v1.1.0', kind: 'update', result: 'done', detail: '', when: at(0, 9, 0) },
  { id: 'odyssey', name: 'Odyssey Recomp', from_tag: 'v0.2.5', to_tag: 'v0.2.6', kind: 'update', result: 'rolled_back', detail: 'The launcher puts the previous version back at its next start.', when: at(1, 9, 0) },
  { id: 'mine', name: 'Mine', from_tag: '', to_tag: 'v1', kind: 'install', result: 'failed', detail: 'Disk full.', when: at(2, 9, 0) },
];

test('the install history says what each install, update and rollback ended as', () => {
  const html = dlPage([], {}, { instHist: INST }).pageDownloads();
  assert.match(html, /<h2>Install History<span class="dl-n">3<\/span><\/h2>/);
  // A done update: the versions it went between, nothing flagged.
  assert.match(html, /<b>Lost Odyssey<\/b><span class="dl-sub"><span>Updated v1\.0\.0 → <span class="gs-new">v1\.1\.0<\/span><\/span><\/span>/);
  // A rollback: plainly marked, with the core's own words under it.
  assert.match(html, /<b>Odyssey Recomp<\/b><span class="dl-sub"><span>Updated v0\.2\.5 → <span class="gs-new">v0\.2\.6<\/span><\/span><span class="tag paused">Restored Previous Version<\/span><\/span><span class="dl-sub"><span dir="auto">The launcher puts the previous version back at its next start\.<\/span><\/span>/);
  // A failure: marked, with what went wrong.
  assert.match(html, /<b>Mine<\/b><span class="dl-sub"><span>Installed v1<\/span><span class="tag ended">Failed<\/span><\/span><span class="dl-sub"><span dir="auto">Disk full\.<\/span><\/span>/);
});

test('a done install carries no badge, and the rows link to the games the launcher knows', () => {
  const html = dlPage([], {}, { instHist: INST }).pageDownloads();
  // The done row says the versions and nothing else; the other two carry their mark, once each.
  assert.equal(html.match(/Restored Previous Version/g).length, 1);
  assert.equal(html.match(/tag ended">Failed/g).length, 1);
  // Rows for games the launcher knows open their page; one it doesn't has no link.
  assert.match(html, /<div class="dl-row link" data-act="open" data-id="lostodyssey"><div class="mid"><b>Lost Odyssey<\/b>/);
  assert.match(html, /<div class="dl-row"><div class="mid"><b>Mine<\/b>/);
  assert.doesNotMatch(html, /data-act="open" data-id="mine"/);
});

test('install history alone keeps the page off its empty state', () => {
  const html = dlPage([], {}, { instHist: [INST[0]] }).pageDownloads();
  assert.match(html, /Install History/);
  assert.doesNotMatch(html, /No downloads/);
});

test('no install history, no shelf', () => {
  const html = dlPage([{ ...PROV }], {}).pageDownloads();
  assert.doesNotMatch(html, /Install History/);
});

// Big Picture: the one trust mark that needs saying without opening anything.
function tvPage(more = {}) {
  const c = vm.createContext({
    ...helpers,
    S: { jobs: {}, recent: [], updates: {}, library: {}, dlHist: [], launcherUpd: null, version: '0.90.0-beta.67', building: null, buildQ: [], setupJobs: {}, ...more },
    verName: (v) => v, thumbOf: String,
    backdrop: () => '', bar: () => '', region: (s) => s, pageHead: (s) => s, hints: () => '',
    libAppOf: (id) => ({ id, name: id }), media: String, SCAN_TIP: '', progress: () => '', cleanMsg: String,
    scanInfo: () => ({ cls: 'ok', ic: '✓', text: 'Safe' }),
    checkAllState: () => ({ look: '', label: '' }), checkedAgo: () => '', checkAllIcon: () => '',
  });
  vm.runInContext(topFn('latestPerGame') + topFn('buildsNow') + topFn('buildPct') + topFn('buildLine') + topFn('buildBar') + tvFn('scanTag') + tvFn('pageDownloads'), c);
  return c.pageDownloads();
}

test("Big Picture marks a download that didn't match its checksum", () => {
  const html = tvPage({ dlHist: [{ id: 'lostodyssey', name: 'Lost Odyssey', tag: 'v1.1.0', when: at(0, 10, 1), integrity: 'mismatch' }] });
  assert.match(html, /<span class="scan-pill bad" title="Mismatch"><i>✕<\/i>Mismatch<\/span>/);
});

test("Big Picture leaves verified and unverified downloads alone", () => {
  const ok = tvPage({ dlHist: [{ id: 'lostodyssey', name: 'Lost Odyssey', tag: 'v1.1.0', when: at(0, 10, 1), integrity: 'verified' }] });
  assert.doesNotMatch(ok, /Mismatch/);
  const plain = tvPage({ dlHist: [{ id: 'lostodyssey', name: 'Lost Odyssey', tag: 'v1.1.0', when: at(0, 10, 1) }] });
  assert.doesNotMatch(plain, /Mismatch/);
});
