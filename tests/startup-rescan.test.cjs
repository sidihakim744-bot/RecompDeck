const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8');
const plain = (x) => JSON.parse(JSON.stringify(x));
const code = [
  app.match(/^function rescanIssues.*$/m)[0],
  app.match(/^function rescanSection\(\) \{[\s\S]*?\n\}/m)[0],
  app.match(/^async function rescanUse\(it\) \{[\s\S]*?\n\}/m)[0],
  app.match(/^function startupRescan\(\) \{[\s\S]*?\n\}/m)[0],
].join('\n');

function context(extra = {}) {
  const c = vm.createContext({
    S: { library: {}, rescan: [] },
    t: (s) => s,
    tf: (s, v) => s.replace(/\{(\w+)\}/g, (_, k) => v[k]),
    esc: String,
    invoke: async () => null,
    refreshState: async () => {},
    render: () => {},
    toast: () => {},
    fail: (e) => { throw e; },
    ...extra,
  });
  vm.runInContext(code, c);
  return c;
}

test('no needs-attention section when the rescan found nothing', () => {
  const c = context();
  assert.equal(c.rescanSection(), '');
  c.S.rescan = [{ id: 'g1', status: 'ok' }];
  assert.equal(c.rescanSection(), '');
  c.S.rescan = undefined;
  assert.equal(c.rescanSection(), '');
});

test('moved and missing games are listed with the actions that fix them', () => {
  const c = context({
    S: {
      library: { g1: { name: 'Sky Racer' }, g2: { name: 'Cave Quest' } },
      rescan: [
        { id: 'g1', status: 'moved', path: '/games/SkyRacer', exe: 'SkyRacer.exe', found_path: '/games/SkyRacer-v2', found_exe: 'SkyRacer.exe', found_full: '/games/SkyRacer-v2/SkyRacer.exe' },
        { id: 'g2', status: 'missing', path: '/games/CaveQuest', exe: 'CaveQuest.exe' },
      ],
    },
  });
  const html = c.rescanSection();
  assert.ok(html.includes('Needs Attention'));
  assert.ok(html.includes('Sky Racer'));
  assert.ok(html.includes('Moved'));
  assert.ok(html.includes('Found nearby: /games/SkyRacer-v2'));
  assert.ok(html.includes('data-act="rescan-use"'));
  assert.ok(html.includes('Cave Quest'));
  assert.ok(html.includes('Missing'));
  assert.ok(html.includes("isn't there anymore."));
  assert.ok(html.includes('data-act="rescan-locate"'));
  assert.equal((html.match(/data-act="rescan-forget"/g) || []).length, 2);
  assert.equal((html.match(/Remove from Library/g) || []).length, 2);
});

test('the startup ask happens once, and an off answer shows nothing', async () => {
  let calls = 0;
  const c = context({
    invoke: async (cmd) => {
      calls += 1;
      assert.equal(cmd, 'startup_rescan_scan');
      return { enabled: false, checked: 0, attention: [{ id: 'g1', status: 'missing' }] };
    },
  });
  await c.startupRescan();
  await c.startupRescan();
  assert.equal(calls, 1);
  assert.deepEqual(plain(c.S.rescan), []);
});

test('an on answer keeps the attention list for the Library', async () => {
  let draws = 0;
  const c = context({
    invoke: async () => ({ enabled: true, checked: 3, attention: [{ id: 'g1', status: 'missing' }] }),
    render: () => { draws += 1; },
  });
  await c.startupRescan();
  assert.deepEqual(plain(c.S.rescan), [{ id: 'g1', status: 'missing' }]);
  assert.equal(draws, 1);
});

test('a program renamed in its own folder is pointed at with set_exe only', async () => {
  const seen = [];
  const c = context({
    S: { library: { g1: { name: 'Sky Racer' } }, rescan: [{ id: 'g1', status: 'moved' }] },
    invoke: async (cmd, args) => { seen.push([cmd, args]); return { id: 'g1' }; },
  });
  await c.rescanUse({ id: 'g1', path: '/games/SkyRacer', exe: 'SkyRacer.exe', found_path: '/games/SkyRacer', found_exe: 'SkyRacerRecomp.exe', found_full: '/games/SkyRacer/SkyRacerRecomp.exe' });
  assert.deepEqual(plain(seen), [['set_exe', { id: 'g1', path: '/games/SkyRacer/SkyRacerRecomp.exe' }]]);
  assert.deepEqual(plain(c.S.rescan), []);
});

test('a folder that moved is used with locate_game only', async () => {
  const seen = [];
  const c = context({
    S: { library: { g1: { name: 'Sky Racer' } }, rescan: [] },
    invoke: async (cmd, args) => { seen.push([cmd, args]); return { id: 'g1', name: 'Sky Racer' }; },
  });
  await c.rescanUse({ id: 'g1', path: '/games/SkyRacer', exe: 'SkyRacer.exe', found_path: '/games/SkyRacer-v2', found_exe: 'SkyRacer.exe', found_full: '/games/SkyRacer-v2/SkyRacer.exe' });
  assert.deepEqual(plain(seen), [['locate_game', { id: 'g1', path: '/games/SkyRacer-v2' }]]);
});

test('a folder that moved and a program that was renamed take both', async () => {
  const seen = [];
  const c = context({
    S: { library: { g1: { name: 'Sky Racer' } }, rescan: [] },
    invoke: async (cmd, args) => { seen.push([cmd, args]); return { id: 'g1', name: 'Sky Racer' }; },
  });
  await c.rescanUse({ id: 'g1', path: '/games/SkyRacer', exe: 'SkyRacer.exe', found_path: '/games/SkyRacer-v2', found_exe: 'SkyRacerRecomp.exe', found_full: '/games/SkyRacer-v2/SkyRacerRecomp.exe' });
  assert.deepEqual(plain(seen), [
    ['locate_game', { id: 'g1', path: '/games/SkyRacer-v2' }],
    ['set_exe', { id: 'g1', path: '/games/SkyRacer-v2/SkyRacerRecomp.exe' }],
  ]);
});
