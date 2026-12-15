// Searching the Library in Big Picture: a Search chip on the Library page, and the on-screen
// keyboard (tvSearch) carrying the query wherever its caller keeps it instead of Discover's
// TV.dq. The real pageLibrary and tvSearch from ui/tv.js, the stage around them mocked away.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const app = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8');
const tv = fs.readFileSync(path.join(__dirname, '../ui/tv.js'), 'utf8');
const fnTv = (name) => {
  const start = tv.indexOf(`  function ${name}(`);
  assert.ok(start >= 0, name);
  return tv.slice(start, tv.indexOf('\n  }', start) + 4);
};
const line = (start, src = app) => {
  const i = src.indexOf(start);
  assert.ok(i >= 0, start);
  return src.slice(i, src.indexOf('\n', i));
};

// pageLibrary with three library games; libView shows the ids it was given.
function libCtx(lq) {
  const c = vm.createContext({
    S: { settings: { ui: {} } },
    TV: { lq },
    window: {},
    esc: (s) => String(s), t: (s) => s, svg: () => '[svg]',
    installed: () => [{ a: { id: 'alpha', name: 'Alpha' } }, { a: { id: 'beta', name: 'Beta' } }, { a: { id: 'alpine', name: 'Alpine' } }],
    saved: () => ({}), byId: () => null,
    backdrop: () => '[bg]', bar: () => '[bar]', hints: () => '[hints]',
    region: (inner) => inner,
    libView: (list) => `[lib:${list.map((a) => a.id).join(',')}]`,
  });
  vm.runInContext([line('const fold ='), line('const sfold ='), app.match(/^const sMatch = [\s\S]*?^};/m)[0], 'window.sMatch = sMatch;'].join('\n'), c);
  vm.runInContext(fnTv('pageLibrary'), c);
  return c;
}
const libPage = (lq) => vm.runInContext('pageLibrary()', libCtx(lq));

test('the Library page carries a Search chip', () => {
  assert.match(libPage(''), /data-f data-key="g:@libsearch" data-tvact="libsearch"/);
});

test('the Library search narrows the list to matching names', () => {
  const html = libPage('alp');
  assert.match(html, /\[lib:alpha,alpine\]/);
  assert.doesNotMatch(html, /beta/);
  assert.match(html, /act[^>]*data-key="g:@libsearch"/);
});

test('without a search the whole Library shows, and a search with no match says so', () => {
  assert.match(libPage(''), /\[lib:alpha,beta,alpine\]/);
  const none = libPage('zzz');
  assert.doesNotMatch(none, /\[lib:/);
  assert.match(none, /Nothing matches\. Try another search or clear the filters\./);
});

// tvSearch with the stage mocked: sheet() keeps what the keyboard was given, draw counts.
function searchCtx() {
  const c = vm.createContext({
    TV: { dq: '', sheet: null },
    root: {}, $: () => null,
    esc: (s) => String(s), t: (s) => s, svg: () => '[svg]', glyph: () => '[g]',
    sheet: (title, items, kind, head) => { c.TV.sheet = {}; c.seen = { title, items, kind, head }; },
    closeSheet: () => {}, draw: () => { c.draws += 1; }, setScroll: () => {}, sfx: () => {},
    setTimeout, clearTimeout,
  });
  c.draws = 0;
  c.seen = null;
  vm.runInContext(tv.match(/^  const KEYS = .*$/m)[0], c);
  vm.runInContext(fnTv('tvSearch'), c);
  return c;
}

test('tvSearch carries the query through its caller\'s get and set, and lands where it was told', async () => {
  const c = searchCtx();
  let q = '';
  c.tvSearch({ get: () => q, set: (v) => { q = v; }, focusKey: 'g:@libsearch' });
  const kb = c.TV.sheet.kb;
  kb.type('a');
  kb.type('b');
  assert.equal(q, 'ab');
  c.TV.sheet.keys('y');
  assert.equal(q, 'ab ');
  c.TV.sheet.keys('x');
  assert.equal(q, 'ab');
  kb.del();
  assert.equal(q, 'a');
  // Typing redraws the page under the sheet, focused back on the search chip.
  await new Promise((r) => setTimeout(r, 280));
  assert.ok(c.draws >= 1);
  assert.equal(c.TV.focusKey, 'g:@libsearch');
  const before = c.draws;
  c.TV.sheet.onClose();
  assert.equal(c.TV.focusKey, 'g:@libsearch');
  assert.ok(c.draws > before);
});

test('tvSearch without options still searches Discover through TV.dq', async () => {
  const c = searchCtx();
  c.TV.dq = 'xy';
  c.tvSearch();
  c.TV.sheet.kb.type('z');
  assert.equal(c.TV.dq, 'xyz');
  c.TV.sheet.kb.del();
  assert.equal(c.TV.dq, 'xy');
  await new Promise((r) => setTimeout(r, 280));
  assert.equal(c.TV.focusKey, 'g:@search');
});
