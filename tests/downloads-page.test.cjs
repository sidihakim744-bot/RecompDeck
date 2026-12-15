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
  esc: String,
  tf: (s, values) => s.replace(/\{(\w+)\}/g, (_, k) => values[k]),
  tn: (n, one, many) => (n === 1 ? one : many.replace('{n}', n)),
};

function appContext() {
  const c = vm.createContext({ ...helpers });
  vm.runInContext(topFn('latestPerGame') + topFn('dayOf') + topConst('clockOf') + topFn('withNewVer') + topFn('didWhat') + 'globalThis.clockOf = clockOf;', c);
  return c;
}

const at = (daysAgo, h, m) => {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, h, m).getTime() / 1000;
};

test('Recent keeps only the newest download of a game installed three times', () => {
  const hist = [
    { id: 'lostodyssey', when: 30 },
    { id: 'lostodyssey', when: 20 },
    { id: 'odyssey', when: 15 },
    { id: 'lostodyssey', when: 10 },
  ];
  const rows = appContext().latestPerGame(hist);
  assert.deepEqual(rows.map((h) => `${h.id}@${h.when}`), ['lostodyssey@30', 'odyssey@15']);
});

test('a download finished today goes under today', () => {
  assert.equal(appContext().dayOf(at(0, 10, 1)), 'today');
});

test('a download finished late last night goes under yesterday', () => {
  assert.equal(appContext().dayOf(at(1, 23, 50)), 'yesterday');
});

test('an older download goes under its date', () => {
  assert.doesNotMatch(appContext().dayOf(at(5, 9, 5)), /today|yesterday/);
});

test('a row shows only the time, in the player\'s clock', () => {
  assert.equal(appContext().clockOf(at(0, 9, 5)), '09:05');
});

test('an update says which version it came from and went to, the new one in the update blue', () => {
  assert.equal(appContext().didWhat({ update: true, from: 'v1.0.0', tag: 'v1.1.0' }), 'Updated v1.0.0 → <span class="gs-new">v1.1.0</span>');
});

test('a fresh install says the version it installed', () => {
  assert.equal(appContext().didWhat({ update: false, tag: 'v1.1.0' }), 'Installed v1.1.0');
});

// Big Picture's Downloads page, drawn for real with plain stand-ins for its helpers.
function tvPage(more = {}) {
  const c = vm.createContext({
    ...helpers,
    S: { jobs: {}, recent: [], updates: {}, library: {}, dlHist: [], launcherUpd: null, version: '0.90.0-beta.67', building: null, buildQ: [], setupJobs: {}, ...more },
    verName: (v) => v, thumbOf: String,
    backdrop: () => '', bar: () => '', region: (s) => s, pageHead: (s) => s, hints: () => '',
    libAppOf: (id) => ({ id, name: id }), media: String, SCAN_TIP: '', progress: () => '', cleanMsg: String,
    scanInfo: () => ({ cls: 'ok', ic: '✓', text: 'Safe' }),
    // The Check for Updates line has its own tests in tv-downloads.test.cjs.
    checkAllState: () => ({ look: '', label: '' }), checkedAgo: () => '', checkAllIcon: () => '',
  });
  vm.runInContext(topFn('latestPerGame') + topFn('buildsNow') + topFn('buildPct') + topFn('buildLine') + topFn('buildBar') + tvFn('scanTag') + tvFn('pageDownloads'), c);
  return c.pageDownloads();
}

test('Big Picture lists a game installed three times once', () => {
  const html = tvPage({ dlHist: [1, 2, 3].map((n) => ({ id: 'lostodyssey', tag: 'v1.1.0', when: n })) });
  assert.equal(html.match(/data-key="scan:lostodyssey@v1\.1\.0"/g).length, 1);
});

test("Big Picture's Downloads shows a running build with its bar", () => {
  const html = tvPage({ setupJobs: { banjo: { step: 'extras', pct: 0.42, extras: true } } });
  assert.match(html, /data-key="b:banjo".*?<span data-build-line="banjo">Building the game · 42%<\/span>/);
});

test("on Big Picture's Downloads, A on a running build opens its window too", () => {
  const html = tvPage({ setupJobs: { banjo: { step: 'extras', pct: 0.42, extras: true } } });
  assert.match(html, /data-key="b:banjo" data-go-game="banjo" data-build-open="1">/);
});

test("on Big Picture's Downloads, a build that hasn't sent its first step only opens the game", () => {
  const html = tvPage({ building: 'banjo' });
  assert.match(html, /data-key="b:banjo" data-go-game="banjo">/);
});

test("on Big Picture's Downloads, a build waiting its turn only opens the game", () => {
  const html = tvPage({ buildQ: ['zelda'] });
  assert.doesNotMatch(html, /data-build-open/);
});

test("Big Picture's Downloads shows a build waiting its turn", () => {
  const html = tvPage({ buildQ: ['zelda'] });
  assert.match(html, /data-key="b:zelda".*?<small>Waiting to build<\/small>/);
});

test("Big Picture's Downloads leaves out a setup with no build step", () => {
  const html = tvPage({ setupJobs: { banjo: { step: 'verify', pct: 0.4, extras: false } } });
  assert.doesNotMatch(html, /b:banjo/);
});

const CATALOG = {
  lostodyssey: { name: 'Lost Odyssey', repo: 'freefrank/LostOdysseyRecomp' },
  odyssey: { name: 'Odyssey Recomp', repo: 'aboood40091/odyssey' },
  mine: { name: 'Mine', repo: 'me/mine' },
  srcgame: { name: 'Original Game Copy', source: 'One' },
};

// The desktop Downloads page, drawn for real with plain stand-ins for its helpers.
function desktopPage(hist, library, more = {}) {
  const c = vm.createContext({
    ...helpers,
    S: { jobs: {}, paused: {}, recent: [], updates: {}, library, dlHist: hist, settings: { ui: {} }, launcherUpd: null, building: null, buildQ: [], setupJobs: {}, ...more },
    fmtB: String, byId: (id) => CATALOG[id], scanPill: (h) => (h.update ? `[safe ${h.tag}]` : ''), pic: () => '', thumbOf: String, N_: (s) => s,
    pct: () => 0, DOWN: '', dlLine: (id) => `line of ${id}`, btLine: () => '', dlTarget: () => 'Update to v2', buildLine: () => 'Building the game · 3%', buildPct: () => 3,
    updateBuildDue: (id) => (more.due || []).includes(id),
  });
  const consts = ['INFO_I', 'BUILT_I', 'BUILT_TIP', 'OPEN_I', 'CHEV_D', 'XS', 'when', 'clockOf', 'canPause', 'srcTwinId', 'segJobOf', 'segAnchorOf'].map(topConst).join('\n');
  const code = consts + topFn('latestPerGame') + topFn('dayOf') + topFn('withNewVer') + topFn('didWhat') + topFn('unpackStep') + topFn('progLabel') + topFn('jobTorrentNative') + topFn('installSegments') + topFn('segChainOpts') + topFn('segSpeakId') + topFn('segWord') + topFn('segInnerHTML') + topFn('segTrackHTML') + topFn('progress') + topFn('buildsNow') + topFn('dlTitle') + topFn('dlFreeLine') + topFn('checkedAgo') + topFn('checkAllState') + topBlock('CHECK_ALL_P') + topConst('checkAllIcon') + topFn('checkAllBtn') + topFn('pageDownloads');
  vm.runInContext(code, c);
  return c.pageDownloads();
}

test('a Recent row has the time and a quiet Patch Notes button that opens the game\'s Updates tab', () => {
  const html = desktopPage([{ id: 'lostodyssey', tag: 'v1.1.0', when: at(0, 10, 1) }], { lostodyssey: { tag: 'v1.1.0' } });
  assert.match(html, /<span class="dl-time">10:01<\/span><button type="button" class="dl-notes" data-act="upd-game" data-id="lostodyssey"/);
});

test('a local build has no releases, so its Recent row has no Patch Notes', () => {
  const html = desktopPage([{ id: 'mine', tag: 'own', when: at(0, 9, 0) }], { mine: { tag: 'own', local: true } });
  assert.doesNotMatch(html, /data-act="upd-game"/);
  assert.match(html, /<span class="dl-notes" aria-hidden="true"><\/span>/);
});

test('Recent puts each day under its own header', () => {
  const html = desktopPage([{ id: 'lostodyssey', tag: 'v1.1.0', when: at(0, 10, 1) }, { id: 'odyssey', tag: '0.2.6', when: at(5, 9, 0) }], {});
  assert.equal(html.match(/<div class="dl-day">/g).length, 2);
  assert.match(html, /<div class="dl-day">today<\/div>/);
});

test("a game downloaded several times is one Recent row, with nothing folded under it", () => {
  const hist = [3, 2, 1].map((n) => ({ id: 'lostodyssey', tag: 'v1.1.0', update: n > 1, from: 'v1.0.0', when: at(0, 10, n) }));
  const html = desktopPage(hist, {});
  assert.equal(html.match(/<b>Lost Odyssey<\/b>/g).length, 1);
  assert.doesNotMatch(html, /earlier/);
});

test('Downloads is one page: no tabs and no launcher banner, even with a launcher update', () => {
  const html = desktopPage([{ id: 'lostodyssey', tag: 'v1.1.0', when: at(0, 10, 1) }], {}, { launcherUpd: { version: '0.90.0-beta.68' } });
  assert.doesNotMatch(html, /data-act="dl-tab"/);
  assert.doesNotMatch(html, /self-update|RecompDeck/);
});

test('the totals line is gone: each download shows its own numbers', () => {
  const hist = [{ id: 'lostodyssey', tag: 'v1.1.0', update: true, size: 100, secs: 2, when: at(0, 10, 1) }];
  assert.doesNotMatch(desktopPage(hist, {}), /dl-totals|average/);
});

// Lost Odyssey downloading, Odyssey waiting its turn, Mine held back for the build before it.
const MOVING = { lostodyssey: { id: 'lostodyssey', phase: 'download', done: 50, total: 100 }, odyssey: { id: 'odyssey', phase: 'queued' }, mine: { id: 'mine', phase: 'queued', held: true } };

test('every download is one Downloading list, with no Up Next', () => {
  const html = desktopPage([], {}, { jobs: MOVING });
  assert.match(html, /<h2>Downloading<span class="dl-n">3<\/span><\/h2>/);
  assert.doesNotMatch(html, /Up Next|dl-hero/);
});

test('the download that is moving comes first, with its line and progress', () => {
  const html = desktopPage([], {}, { jobs: MOVING });
  assert.match(html, /<div class="dl-list"><div class="dl-row dl-moving">.*?<div class="dl-name"><b>Lost Odyssey<\/b><\/div><span class="dl-phase" data-dl-phase="lostodyssey">line of lostodyssey<\/span><span class="dl-bt" data-dl-bt="lostodyssey" hidden><\/span><div class="prog" data-prog="lostodyssey">/);
});

test('a download waiting its turn is a quiet row that says what it will be, Queued, and a cancel cross', () => {
  const html = desktopPage([], {}, { jobs: MOVING });
  assert.match(html, /<b>Odyssey Recomp<\/b><span class="dl-sub"><span>Update to v2<\/span><\/span><\/div><span class="dl-state">Queued<\/span><button type="button" class="btn sm sq" data-act="cancel" data-id="odyssey" aria-label="Cancel"/);
  assert.doesNotMatch(html, /data-prog="odyssey"/);
});

test('an update held back for a build says it waits for the build before it', () => {
  const html = desktopPage([], {}, { jobs: MOVING, queue: [{ id: 'mine', waits_build: true }], queueBlocked: true });
  assert.match(html, /<b>Mine<\/b><span class="dl-sub"><span>Update to v2 · Waiting for the build before it<\/span>/);
});

// The list's title says what's moving now.
const titleOf = (more) => desktopPage([], {}, more).match(/<h2>([^<]*)<span class="dl-n">/)[1];
const BUILDING = { setupJobs: { odyssey2: { step: 'extras', extras: true } } };

test('the title says Downloading while only downloads move', () => {
  assert.equal(titleOf({ jobs: MOVING }), 'Downloading');
});

test('the title says Building while only a build moves', () => {
  assert.equal(titleOf(BUILDING), 'Building');
});

test('the title says Downloading and building while a download and a build both move', () => {
  assert.equal(titleOf({ ...BUILDING, jobs: { lostodyssey: MOVING.lostodyssey } }), 'Downloading and building');
});

test('a download waiting for the build does not change the title', () => {
  assert.equal(titleOf({ ...BUILDING, jobs: { mine: MOVING.mine } }), 'Building');
});

test('a build waiting behind a moving download does not change the title', () => {
  assert.equal(titleOf({ jobs: { lostodyssey: MOVING.lostodyssey }, buildQ: ['odyssey2'] }), 'Downloading');
});

test('with nothing moving, the title says what waits', () => {
  assert.equal(titleOf({ buildQ: ['odyssey2'] }), 'Building');
});

test('a build right after an update is in the list, moving, with a cross that stops the build', () => {
  const html = desktopPage([], {}, { building: 'odyssey' });
  assert.match(html, /<h2>Building<span class="dl-n">1<\/span><\/h2>/);
  assert.match(html, /<div class="dl-row dl-moving">.*?<span class="dl-phase" data-build-line="odyssey">Building the game · 3%<\/span><div class="prog" data-build-prog="odyssey"><div class="track"><i style="width:3%">/);
  assert.match(html, /data-act="build-cancel" data-id="odyssey"/);
});

test("a build started from its game's page is in the list, moving, with a cross that stops it", () => {
  const html = desktopPage([], {}, { setupJobs: { odyssey: { step: 'extras', extras: true } } });
  assert.match(html, /<div class="dl-row dl-moving">.*?<span class="dl-phase" data-build-line="odyssey">Building the game · 3%<\/span>/);
  assert.match(html, /data-act="build-cancel" data-id="odyssey"/);
});

test("a first Easy Setup build has no pill: it isn't an update", () => {
  const html = desktopPage([], { odyssey: { tag: 'v3' } }, { setupJobs: { odyssey: { step: 'extras', extras: true } } });
  assert.match(html, /<div class="dl-name"><b>Odyssey Recomp<\/b><\/div>/);
});

test("Finish the Update's build has the pill of the version it builds", () => {
  const html = desktopPage([], { odyssey: { tag: 'v3' } }, { setupJobs: { odyssey: { step: 'extras', extras: true } }, due: ['odyssey'] });
  assert.match(html, /<div class="dl-name"><b>Odyssey Recomp<\/b>\[safe v3\]<\/div>/);
});

test('a game queued to build whose build already runs shows once, building', () => {
  const html = desktopPage([], {}, { buildQ: ['odyssey'], setupJobs: { odyssey: { step: 'extras', extras: true } } });
  assert.equal(html.match(/data-act="build-cancel" data-id="odyssey"/g).length, 1);
  assert.doesNotMatch(html, /Waiting to build/);
});

// The builds running now, with the real helper.
function buildsNowOf(more) {
  const c = vm.createContext({ S: { jobs: {}, building: null, setupJobs: {}, ...more } });
  vm.runInContext(topFn('buildsNow'), c);
  // Copied into this realm's array, so deepEqual compares the items, not the Array types.
  return [...vm.runInContext('buildsNow()', c)];
}

test('the builds running now count each game once: after an update, or from its page', () => {
  assert.deepEqual(buildsNowOf({ building: 'a', setupJobs: { a: { extras: true }, b: { extras: true } } }), ['a', 'b']);
});

test("a game still downloading isn't counted as building", () => {
  assert.deepEqual(buildsNowOf({ jobs: { a: {} }, setupJobs: { a: { extras: true } } }), []);
});

// A build row's line, with the real helpers.
function buildLineOf(ev) {
  const c = vm.createContext({ ...helpers, S: { setupJobs: { g: ev } } });
  vm.runInContext(topFn('buildPct') + topFn('buildLine'), c);
  return vm.runInContext("buildLine('g')", c);
}

test('before its build step, a build says Building the game, with no percentage', () => {
  assert.equal(buildLineOf({ step: 'verify', pct: 0.4, extras: true }), 'Building the game');
});

test('a setup with no build step is not on Downloads', () => {
  assert.deepEqual(buildsNowOf({ setupJobs: { a: { step: 'verify', extras: false } } }), []);
});

test('a build after an update counts before its first step comes in', () => {
  assert.deepEqual(buildsNowOf({ building: 'a' }), ['a']);
});

test("the game's own build step says how far it is", () => {
  assert.equal(buildLineOf({ step: 'extras', pct: 0.42 }), 'Building the game · 42%');
});

test('the build comes after the downloads that are moving and before the ones waiting', () => {
  const html = desktopPage([], {}, { jobs: MOVING, building: 'odyssey2' });
  const order = [...html.matchAll(/data-act="(?:cancel|build-cancel)" data-id="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(order, ['lostodyssey', 'odyssey2', 'odyssey', 'mine']);
});

// A recomp and the original game downloaded for it (S.twinOf) are one install on Downloads:
// one moving row anchored on the recomp, each linked job keeping its own buttons.
const TWIN_JOBS = {
  lostodyssey: { id: 'lostodyssey', phase: 'download', done: 50, total: 100 },
  srcgame: { id: 'srcgame', phase: 'download', done: 25, total: 100 },
};

test('a recomp and its original game moving together are one Downloads row, with both jobs\' buttons', () => {
  const html = desktopPage([], {}, { jobs: TWIN_JOBS, twinOf: { srcgame: 'lostodyssey' } });
  assert.equal(html.match(/<div class="dl-row dl-moving">/g).length, 1);
  assert.match(html, /<div class="dl-name"><b>Lost Odyssey<\/b><\/div><span class="dl-phase" data-dl-phase="lostodyssey">line of lostodyssey<\/span>/);
  assert.doesNotMatch(html, /data-dl-phase="srcgame"/);
  assert.match(html, /data-act="dl-pause" data-id="lostodyssey"/);
  assert.match(html, /data-act="dl-pause" data-id="srcgame"/);
  assert.equal(html.match(/data-act="cancel" data-id="lostodyssey"/g).length, 1);
  assert.equal(html.match(/data-act="cancel" data-id="srcgame"/g).length, 1);
});

test('the Downloads count is the rows shown: a regrouped pair counts once', () => {
  const html = desktopPage([], {}, { jobs: TWIN_JOBS, twinOf: { srcgame: 'lostodyssey' } });
  assert.match(html, /<h2>Downloading<span class="dl-n">1<\/span><\/h2>/);
});

test('a regrouped pair with its original still waiting counts both rows', () => {
  const jobs = { lostodyssey: TWIN_JOBS.lostodyssey, srcgame: { id: 'srcgame', phase: 'queued' } };
  const html = desktopPage([], {}, { jobs, twinOf: { srcgame: 'lostodyssey' } });
  assert.match(html, /<h2>Downloading<span class="dl-n">2<\/span><\/h2>/);
});

test('when the recomp job is gone, the grouped row stays anchored on it and its line describes the original game', () => {
  const html = desktopPage([], {}, { jobs: { srcgame: TWIN_JOBS.srcgame }, twinOf: { srcgame: 'lostodyssey' } });
  assert.equal(html.match(/<div class="dl-row dl-moving">/g).length, 1);
  assert.match(html, /<div class="dl-name"><b>Lost Odyssey<\/b><\/div><span class="dl-phase" data-dl-phase="lostodyssey">line of srcgame<\/span>/);
  assert.equal(html.match(/data-prog="lostodyssey"/g).length, 1);
  assert.match(html, /data-act="dl-pause" data-id="srcgame"/);
  assert.equal(html.match(/data-act="cancel" data-id="srcgame"/g).length, 1);
  assert.doesNotMatch(html, /data-act="dl-pause" data-id="lostodyssey"/);
  assert.doesNotMatch(html, /data-act="cancel" data-id="lostodyssey"/);
});

test('in a Download chain, the grouped row is anchored on the recomp with the original segment first', () => {
  const html = desktopPage([], {}, { jobs: { srcgame: TWIN_JOBS.srcgame }, twinOf: { srcgame: 'lostodyssey' }, twinChain: { lostodyssey: { sourceId: 'srcgame' } } });
  assert.equal(html.match(/<div class="dl-row dl-moving">/g).length, 1);
  // This harness stubs pct() to 0; the shares themselves are asserted in install-segments.
  assert.match(html, /aria-label="Original Game 0% · Recomp 0% · Unpack & Set Up 0%"/);
  assert.doesNotMatch(html, /aria-label="Recomp 100%/);
});

test('a paused recomp beside its moving original game keeps Resume on the grouped row', () => {
  const html = desktopPage([], {}, { jobs: { srcgame: TWIN_JOBS.srcgame }, paused: { lostodyssey: { phase: 'paused', done: 50, total: 100 } }, twinOf: { srcgame: 'lostodyssey' } });
  assert.equal(html.match(/<div class="dl-row dl-moving">/g).length, 1);
  assert.match(html, /data-act="dl-resume" data-id="lostodyssey"/);
  assert.match(html, /data-act="dl-pause" data-id="srcgame"/);
  assert.equal(html.match(/data-act="cancel" data-id="lostodyssey"/g).length, 1);
  assert.equal(html.match(/data-act="cancel" data-id="srcgame"/g).length, 1);
});

test('an original game still waiting is not regrouped: it keeps its quiet row', () => {
  const jobs = { lostodyssey: TWIN_JOBS.lostodyssey, srcgame: { id: 'srcgame', phase: 'queued' } };
  const html = desktopPage([], {}, { jobs, twinOf: { srcgame: 'lostodyssey' } });
  assert.equal(html.match(/<div class="dl-row dl-moving">/g).length, 1);
  assert.match(html, /<b>Original Game Copy<\/b>/);
  assert.match(html, /<span class="dl-state">Queued<\/span>/);
  assert.equal(html.match(/data-act="cancel" data-id="srcgame"/g).length, 1);
});

test('a game queued to build says it waits to build', () => {
  const html = desktopPage([], {}, { buildQ: ['lostodyssey'] });
  assert.match(html, /<b>Lost Odyssey<\/b><span class="dl-sub"><span>Waiting to build<\/span>/);
});

test('the build running now has an Open button just before its cross', () => {
  const html = desktopPage([], {}, BUILDING);
  assert.match(html, /<button type="button" class="btn sm sq" data-act="build-open" data-id="odyssey2" aria-label="Open" title="Open"><svg[^]*?<\/svg><\/button><button type="button" class="btn sm sq" data-act="build-cancel" data-id="odyssey2"/);
});

test("a build after an update that hasn't sent its first step has no Open button yet", () => {
  const html = desktopPage([], {}, { building: 'odyssey' });
  assert.match(html, /data-act="build-cancel" data-id="odyssey"/);
  assert.doesNotMatch(html, /build-open/);
});

test('a game waiting to build has no Open button', () => {
  const html = desktopPage([], {}, { buildQ: ['lostodyssey'] });
  assert.doesNotMatch(html, /build-open/);
});

test('a download has no Open button', () => {
  assert.doesNotMatch(desktopPage([], {}, { jobs: MOVING }), /build-open/);
});

// The click on a build's Open, with the real action and stand-ins for the page and the window.
function openClick(setupJobs) {
  const calls = [];
  const c = vm.createContext({ S: { setupJobs }, go: (view, id) => calls.push(`go ${view} ${id}`), setupModal: (id) => calls.push(`window ${id}`) });
  const line = app.match(/^ {4}case 'build-open': .*$/m)[0].replace(/^ *case 'build-open': /, '');
  vm.runInContext(`(function (id) { ${line} })('odyssey')`, c);
  return calls;
}

test("Open on a running build goes to the game's page and opens the build's window", () => {
  assert.deepEqual(openClick({ odyssey: { step: 'extras', extras: true } }), ['go game odyssey', 'window odyssey']);
});

test("Open on a build that ended before the click only goes to the game's page", () => {
  assert.deepEqual(openClick({}), ['go game odyssey']);
});

test('Pause all shows while something can be paused', () => {
  assert.match(desktopPage([], {}, { jobs: MOVING }), /data-act="dl-pause-all">Pause all</);
});

test('no Pause all when only updates held for a build are waiting', () => {
  const html = desktopPage([], {}, { jobs: { mine: MOVING.mine } });
  assert.doesNotMatch(html, /dl-pause-all/);
});

// The moving download's one line, with the real helpers it uses.
function lineContext(jobs, library = {}, updates = {}) {
  const c = vm.createContext({ ...helpers, S: { jobs, library, updates }, fmtB: String, pct: () => 0 });
  vm.runInContext('const DLSPD = { g: [10] };' + topConst('took') + topFn('unpackStep') + topFn('progLabel') + topFn('dlPhase') + topFn('withNewVer') + topFn('dlTarget') + topFn('dlLine'), c);
  return c;
}

test("the moving download's line has the version, sizes, speed and time left", () => {
  const c = lineContext({ g: { phase: 'download', done: 0, total: 100, speed: 1 } }, { g: { tag: 'v1' } }, { g: 'v2' });
  assert.equal(c.dlLine('g'), 'Update to <span class="gs-new">v2</span> · 0 of 100 · 10/s · 10 sec left');
});

test('a first install says Install on its line', () => {
  const c = lineContext({ g: { phase: 'download', done: 0, total: 100, speed: 1 } });
  assert.match(c.dlLine('g'), /^Install · /);
});

test('before its bytes come, the line says what the download is doing', () => {
  const c = lineContext({ g: { phase: 'unpack', done: 0, total: 0 } });
  assert.equal(c.dlLine('g'), 'Install · Unpacking');
});

test('after the bytes, the line names the step the files are at', () => {
  const c = lineContext({ g: { phase: 'unpack', step: 'swap', done: 0, total: 0 } });
  assert.equal(c.dlLine('g'), 'Install · Swapping in the new files');
});

test('an Updates ready row shows the version it goes to in the update blue', () => {
  const html = desktopPage([], { lostodyssey: { tag: 'v1.1.0' } }, { updates: { lostodyssey: 'v1.2.0' } });
  assert.match(html, /<span>v1\.1\.0 → <span class="gs-new">v1\.2\.0<\/span><\/span>/);
});

test("a moving update shows the store's pill for the version it's getting, beside its name", () => {
  const html = desktopPage([], { lostodyssey: { tag: 'v1' } }, { jobs: { lostodyssey: MOVING.lostodyssey }, updates: { lostodyssey: 'v2' } });
  assert.match(html, /<div class="dl-name"><b>Lost Odyssey<\/b>\[safe v2\]<\/div>/);
});

test("a queued update shows the store's pill after what it will be", () => {
  const html = desktopPage([], { odyssey: { tag: 'v1' } }, { jobs: { odyssey: MOVING.odyssey }, updates: { odyssey: 'v3' } });
  assert.match(html, /<span>Update to v2<\/span>\[safe v3\]<\/span>/);
});

test("a build shows the store's pill for the version it just downloaded", () => {
  const html = desktopPage([], { odyssey: { tag: 'v3' } }, { building: 'odyssey' });
  assert.match(html, /<div class="dl-name"><b>Odyssey Recomp<\/b>\[safe v3\]<\/div>/);
});

test('a first install has no pill while it downloads: its version is not known yet', () => {
  const html = desktopPage([], {}, { jobs: { lostodyssey: MOVING.lostodyssey } });
  assert.match(html, /<div class="dl-name"><b>Lost Odyssey<\/b><\/div>/);
});

const BUILT_HIST = [{ id: 'lostodyssey', tag: 'v1.2.0', from: 'v1.1.0', update: true, when: at(0, 10, 1) }];

test('an update whose build finished says Built in Recent, explained on hover', () => {
  const html = desktopPage(BUILT_HIST, {}, { settings: { ui: { built_after: { lostodyssey: 'v1.2.0' } } } });
  assert.match(html, /<span class="scan-pill built" title="Built again after this update, so it's ready to play\.">.*?Built<\/span>/);
});

test('no Built pill when the build was for another version', () => {
  const html = desktopPage(BUILT_HIST, {}, { settings: { ui: { built_after: { lostodyssey: 'v1.1.0' } } } });
  assert.doesNotMatch(html, /scan-pill built/);
});

test('no Built pill on a game that never built after an update', () => {
  assert.doesNotMatch(desktopPage(BUILT_HIST, {}), /scan-pill built/);
});

test('the Downloads header shows the free space when the core has told us', () => {
  const html = desktopPage([], {}, { libs: [{ path: '/games', default: true, free: 12345 }] });
  assert.match(html, /<p class="dl-free">12345 free<\/p>/);
});

// The core's download queue: asking for an install puts it in that queue at once (the core
// starts it at its turn), the window draws the queue it is told about (applyDlQueue, from the
// dlqueue events), and ↑/↓ ask the core to swap it — no line is kept, or pumped, here.
function dlQueueContext(jobs) {
  const c = vm.createContext({
    S: { jobs, paused: {}, queue: [], queueBlocked: false, library: {}, building: null, buildQ: [], pumping: false, afterUpd: new Set() },
    parentId: (id) => id, render: () => {}, window: {},
    t: (s) => s, tf: (s, v) => s.replace(/\{(\w+)\}/g, (_, k) => v[k]),
    byId: (id) => ({ id, name: 'Chain Recomp' }),
  });
  c.calls = [];
  c.invoke = (cmd, args) => { c.calls.push([cmd, args]); return Promise.resolve(); };
  c.fail = () => {};
  c.toasts = [];
  c.toast = (text, bad) => { c.toasts.push({ text, bad }); };
  const code = topConst('buildsAfterUpdate') + ['dlSlots', 'dlBuildsBusy', 'dlBuildsNotify', 'applyDlQueue', 'dlArgs', 'sourceInstallArgs', 'enqueueDl', 'moveDlWait', 'cancelDownload', 'resumeDl', 'twinChainRecomp', 'abortTwinChain'].map((n) => topFn(n)).join('\n') + app.match(/^async function pauseAll\([^]*?^}/m)[0];
  vm.runInContext(code, c);
  c.heldIds = () => c.S.queue.map((q) => q.id);
  c.coreQueue = (jobs) => c.applyDlQueue({ jobs });
  return c;
}

test('an install asked for while one is moving goes straight to the core queue, which starts it at its turn', async () => {
  const c = dlQueueContext({ a: { id: 'a', phase: 'download' } });
  await c.enqueueDl({ id: 'b', kind: 'release', tag: 'v2' });
  await c.enqueueDl({ id: 'c', kind: 'source', option: 1, host: 'h.example' });
  // Asked for at once, with their arguments: nothing starts them locally, and nothing waits here.
  assert.deepEqual(JSON.parse(JSON.stringify(c.calls)), [
    ['install', { id: 'b', dir: null, tag: 'v2', file: null, waitsBuild: false, group: null }],
    ['install_source', { id: 'c', option: 1, host: 'h.example', waitsBuild: false, group: null }],
  ]);
  assert.equal(c.S.jobs.b, undefined);
  // What draws them waiting is the core's queue, told back.
  c.coreQueue([{ id: 'b', kind: 'release' }, { id: 'c', kind: 'source' }]);
  assert.deepEqual(c.heldIds(), ['b', 'c']);
  assert.equal(c.S.jobs.b.phase, 'queued');
  assert.equal(c.S.jobs.b.held, true);
  assert.equal(c.S.jobs.a.phase, 'download');
});

test('the notified queue is the order shown, and a job the core started leaves the waiting shape', () => {
  const c = dlQueueContext({ a: { id: 'a', phase: 'download' } });
  c.coreQueue([{ id: 'b', kind: 'release' }, { id: 'c', kind: 'release' }]);
  c.moveDlWait('c', -1);
  assert.deepEqual(JSON.parse(JSON.stringify(c.calls)), [['dl_queue_move', { id: 'c', dir: -1 }]]);
  c.coreQueue([{ id: 'c', kind: 'release' }, { id: 'b', kind: 'release' }]);
  assert.deepEqual(c.heldIds(), ['c', 'b']);
  // The core started/mock: b is told about as running, then drops out of the queue.
  c.S.jobs.b = { id: 'b', phase: 'prepare' };
  c.coreQueue([{ id: 'c', kind: 'release' }]);
  assert.equal(c.S.jobs.b.phase, 'prepare');
  assert.deepEqual(c.heldIds(), ['c']);
});

test('cancelling a queued chain copy asks the core to take it out, ends the chain and frees its held slot', async () => {
  const c = dlQueueContext({ a: { id: 'a', phase: 'download' } });
  c.S.twinChain = { recomp: { sourceId: 'b' } };
  c.coreQueue([{ id: 'b', kind: 'source', group: 'recomp' }]);
  await c.cancelDownload('b');
  assert.ok(c.calls.some(([cmd, args]) => cmd === 'cancel' && args.id === 'b'));
  assert.ok(c.calls.some(([cmd, args]) => cmd === 'dl_queue_release_group' && args.group === 'recomp'));
  assert.equal(c.S.twinChain.recomp, undefined);
  assert.match(c.toasts[0].text, /original game download was cancelled.*was not installed/);
  // The core took it out of the queue: the notified queue no longer draws it.
  c.coreQueue([]);
  assert.equal(c.S.jobs.b, undefined);
});

test('cancelling a queued install asks the core and draws nothing locally', async () => {
  const c = dlQueueContext({ a: { id: 'a', phase: 'download' } });
  c.coreQueue([{ id: 'b', kind: 'release' }, { id: 'c', kind: 'release' }]);
  await c.cancelDownload('b');
  assert.deepEqual(JSON.parse(JSON.stringify(c.calls)), [['cancel', { id: 'b' }]]);
  c.coreQueue([{ id: 'c', kind: 'release' }]);
  assert.deepEqual(c.heldIds(), ['c']);
  assert.equal(c.S.jobs.b, undefined);
  assert.equal(c.S.jobs.a.phase, 'download');
});

test('Pause all is one core command, not a pause apiece from the window', async () => {
  const c = dlQueueContext({ a: { id: 'a', phase: 'download' }, b: { id: 'b', phase: 'queued', held: true } });
  await c.pauseAll();
  assert.deepEqual(JSON.parse(JSON.stringify(c.calls)), [['dl_pause_all', null]]);
});

test('resuming a paused source download asks the core again with the arguments it was first asked with', async () => {
  const c = dlQueueContext({});
  c.S.dlArgs = { b: { id: 'b', srcOption: 2, srcHost: 'h.example' } };
  c.S.paused = { b: { id: 'b', phase: 'paused' } };
  await c.resumeDl('b');
  assert.equal(c.S.paused.b, undefined);
  // enqueueDl's invoke is fire-and-forget from resumeDl; its call is already made.
  assert.deepEqual(JSON.parse(JSON.stringify(c.calls.filter(([cmd]) => cmd === 'install_source'))), [['install_source', { id: 'b', option: 2, host: 'h.example', waitsBuild: false, group: null }]]);
});

test('no local download queue is left: nothing here holds, shifts or starts the next job', () => {
  const c = dlQueueContext({});
  for (const gone of ['pumpDlQ', 'startDl', 'holdDl', 'pumpUpdates', 'holdUpdate', 'dlMoving', 'updateChainBusy']) assert.equal(c[gone], undefined, gone);
  assert.doesNotMatch(app, /\bS\.dlQ\b|\bS\.updQ\b|\bpumpDlQ\b|\bstartDl\b|\bholdDl\b|\bpumpUpdates\b|\bholdUpdate\b(?!s)|\bdlPauseAll\b|\bdlMoving\b|\bupdateChainBusy\b|\bupdStarting\b|\bstartDownloadQueue\b/);
});

test('the simultaneous setting defaults to 1 and clamps to 1–4', () => {
  const c = dlQueueContext({});
  assert.equal(c.dlSlots({}), 1);
  assert.equal(c.dlSlots(undefined), 1);
  assert.equal(c.dlSlots({ dl_simultaneous: 0 }), 1);
  assert.equal(c.dlSlots({ dl_simultaneous: 2 }), 2);
  assert.equal(c.dlSlots({ dl_simultaneous: 4 }), 4);
  assert.equal(c.dlSlots({ dl_simultaneous: 99 }), 4);
  assert.equal(c.dlSlots({ dl_simultaneous: '3' }), 3);
});

test('with 2 simultaneous downloads every ask still goes to the core queue at once', async () => {
  const c = dlQueueContext({}, { dl_simultaneous: 2 });
  for (const id of ['a', 'b', 'c', 'd']) await c.enqueueDl({ id, kind: 'release' });
  // The window never counts slots: the core starts the first two and keeps the rest waiting.
  assert.deepEqual(JSON.parse(JSON.stringify(c.calls.map(([cmd, args]) => [cmd, args.id]))), [['install', 'a'], ['install', 'b'], ['install', 'c'], ['install', 'd']]);
  c.coreQueue([{ id: 'c', kind: 'release' }, { id: 'd', kind: 'release' }]);
  assert.deepEqual(c.heldIds(), ['c', 'd']);
});

test('with more simultaneous downloads than asks, nothing waits in the core queue', async () => {
  const c = dlQueueContext({}, { dl_simultaneous: 99 });
  for (const id of ['a', 'b', 'c', 'd']) await c.enqueueDl({ id, kind: 'release' });
  assert.equal(c.calls.length, 4);
  c.coreQueue([]);
  assert.deepEqual(c.heldIds(), []);
});

test('cancelling a queued download among several moving asks the core and starts nothing here', async () => {
  const c = dlQueueContext({ a: { id: 'a', phase: 'download' }, b: { id: 'b', phase: 'download' } }, { dl_simultaneous: 2 });
  c.coreQueue([{ id: 'c', kind: 'release' }, { id: 'd', kind: 'release' }]);
  await c.cancelDownload('c');
  assert.deepEqual(JSON.parse(JSON.stringify(c.calls)), [['cancel', { id: 'c' }]]);
  c.coreQueue([{ id: 'd', kind: 'release' }]);
  assert.deepEqual(c.heldIds(), ['d']);
  assert.equal(c.S.jobs.a.phase, 'download');
});

test('a held install has Move up and Move down buttons, the ends disabled', () => {
  const jobs = { ...MOVING, odyssey: { id: 'odyssey', phase: 'queued', held: true } };
  const html = desktopPage([], {}, { jobs, queue: [{ id: 'mine' }, { id: 'odyssey' }] });
  assert.match(html, /<b>Odyssey Recomp<\/b>[^]*?data-act="dl-up" data-id="odyssey" aria-label="Move up" title="Move up">↑<\/button><button type="button" class="btn sm sq" data-act="dl-down" data-id="odyssey" aria-label="Move down" title="Move down" disabled>↓<\/button>/);
  assert.match(html, /data-act="dl-up" data-id="mine" aria-label="Move up" title="Move up" disabled>↑<\/button>/);
});

test('a download already started has no move buttons: its turn is no longer the queue\'s to say', () => {
  const html = desktopPage([], {}, { jobs: MOVING });
  assert.doesNotMatch(html, /data-act="dl-up"|data-act="dl-down"/);
});

test('waiting rows sit in the order their lines will start them', () => {
  const jobs = { lostodyssey: MOVING.lostodyssey, odyssey: { id: 'odyssey', phase: 'queued', held: true }, mine: { id: 'mine', phase: 'queued', held: true } };
  const html = desktopPage([], {}, { jobs, queue: [{ id: 'mine' }, { id: 'odyssey' }] });
  assert.ok(html.indexOf('<b>Mine</b>') < html.indexOf('<b>Odyssey Recomp</b>'));
});

test('the Downloads header has Check for Updates, with when the games were last looked at', () => {
  const html = desktopPage([], {}, { updLookedAt: Date.now() - 3 * 60e3 });
  assert.match(html, /<div class="head">.*<div class="dl-checkall"><button type="button" class="btn sm" data-act="check-all">.*<span>Check for Updates<\/span>.*<\/button><small>Checked 3 min ago<\/small><\/div><\/div>/s);
});
