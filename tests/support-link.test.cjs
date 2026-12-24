// RecompDeck is a fork and has no website of its own: its home is GitHub. No button on a surface a
// player can reach points at the original project's site (recomplauncher.com) or store
// (recompstore.com) — the Support Us buttons are gone, and the About window links the fork's own
// repository. What's left of the old addresses lives only in code the "server" flag hides (reviews,
// accounts, achievements, sharing), which server-off.test.cjs covers.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = (f) => fs.readFileSync(path.join(__dirname, '../ui', f), 'utf8');
const app = read('app.js'), phone = read('phone.js'), tv = read('tv.js');
// A function out of a source file, by name.
const fn = (src, name) => src.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^}`, 'm'))[0];

const OUR_REPO = 'https://github.com/sidihakim744-bot/RecompDeck';

test('no Support Us button and no link to the original project\'s site or support page', () => {
  for (const [name, src] of [['app.js', app], ['phone.js', phone], ['tv.js', tv]]) {
    assert.doesNotMatch(src, /Support Us/, name);
    assert.doesNotMatch(src, /Support RecompDeck/, name);
    assert.doesNotMatch(src, /recomplauncher\.com\/support/, name);
    assert.doesNotMatch(src, /data-act="support"/, name);
    assert.doesNotMatch(src, /data-x="support"/, name);
    assert.doesNotMatch(src, /data-tvact="support"/, name);
    assert.doesNotMatch(src, /const SUPPORT =/, name);
  }
  // Big Picture's About shows the Discord code to scan; the site's and support's are gone.
  assert.doesNotMatch(tv, /qr-site\.svg|qr-support\.svg/, 'tv.js');
  assert.match(tv, /qr-discord\.svg/, 'tv.js');
});

test('the About window is RecompDeck\'s own GitHub, drawn and wired from the real code', async () => {
  const repo = app.match(/^const OUR_REPO = '([^']+)';$/m);
  assert.ok(repo, 'OUR_REPO is defined');
  assert.equal(repo[1], OUR_REPO);
  const opened = [];
  let html = '', act = null;
  const c = vm.createContext({
    S: { version: '1.0.0', os: 'windows', arch: 'x64' },
    t: (s) => s, esc: String, tf: (s) => s, verName: String, OS_NAME: { windows: 'Windows' },
    discordUrl: () => '', checkLauncher: () => {}, fail: () => {}, OUR_REPO: repo[1],
    invoke: async (cmd, args) => { opened.push({ cmd, url: args && args.url }); },
    modal: (h, onAct) => { html = h; act = onAct; },
  });
  vm.runInContext(fn(app, 'aboutModal'), c);
  c.aboutModal();
  assert.doesNotMatch(html, /recomplauncher\.com/, 'no pointer to the upstream site');
  assert.match(html, /data-x="repo"[^>]*>On GitHub</, 'a button for the fork\'s GitHub');
  await act({ dataset: { x: 'repo' } });
  assert.deepEqual(opened, [{ cmd: 'open_url', url: OUR_REPO }]);
});

test('no button names or links Ko-fi itself any more', () => {
  for (const [name, src] of [['app.js', app], ['phone.js', phone], ['tv.js', tv]]) {
    assert.doesNotMatch(src, /ko-?fi/i, name);
  }
  for (const f of fs.readdirSync(path.join(__dirname, '../ui/i18n'))) {
    const words = JSON.parse(read('i18n/' + f));
    assert.ok(!Object.keys(words).some((k) => /ko-?fi/i.test(k)), f);
  }
});

// The catalog is the fork's own (its GitHub Pages), so its offline messages name the catalog and
// never the original project's site.
test('the catalog-offline messages name the catalog, not recomplauncher.com', () => {
  assert.match(app, /Can\\'t reach the catalog right now, so this is the list saved on your PC\./);
  assert.doesNotMatch(app, /Can\\?'t reach recomplauncher\.com/, 'app.js');
  assert.match(phone, /Can't reach the catalog right now\./);
  assert.match(phone, /Can\\'t reach the catalog right now\. Try again in a bit\./);
  // The bare message is gone from the phone; the gated profile lines ("…right now. Try again…") stay.
  assert.doesNotMatch(phone, /recomplauncher\.com right now\."/);
});

test('the update check and the update modals point at RecompDeck, not recomplauncher.com', () => {
  assert.match(app, /Can\\'t reach the site right now\. Try again in a bit\./);
  assert.match(phone, /Can\\'t reach the site right now\. Try again in a bit\./);
  assert.doesNotMatch(app, /download it from recomplauncher\.com/);
  assert.equal((app.match(/download it from RecompDeck\\'s releases page\./g) || []).length, 2);
  assert.match(app, /See the release notes\./);
  assert.doesNotMatch(app, /notes for this version are on recomplauncher\.com/);
});

// The fork's developer docs live in its own repository, so the guide buttons and the issue text a
// recomp developer gets point there.
test('the developer-guide links point at RecompDeck\'s own docs', () => {
  const guide = 'https://github.com/sidihakim744-bot/RecompDeck/blob/main/docs/DEVELOPERS.md';
  assert.equal(app.split(guide).length - 1, 3, 'dev tab, Settings → Developers and the issue text');
  assert.doesNotMatch(app, /recompstore\.com\/hub\?tab=docs/);
  assert.doesNotMatch(app, /recomplauncher\.com\/sdk/);
});