// Copying text: the words on screen can be selected (and copied with Ctrl+C or the web
// view's own right-click menu), while the interactive chrome stays unselectable so a press
// there is still a click or a drag. The contextmenu handler is the real one from ui/app.js,
// run in a vm against fake right-clicks; the CSS half reads the rules as written.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const app = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '../ui/app.css'), 'utf8');

// The first rule whose selector carries the fragment.
function ruleWith(fragment) {
  const m = css.match(new RegExp(`^${fragment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^{]*\\{[^}]*\\}`, 'm'));
  assert.ok(m, fragment);
  return m[0];
}

test('no global user-select:none on the body, so page text can be selected', () => {
  const body = css.match(/^body\{[^}]*\}/m)[0];
  assert.doesNotMatch(body, /user-select:none/, 'the old blanket none made every word uncopyable');
});

test('the words a player may copy are selectable text', () => {
  // Already there: paths, toasts, errors, settings descriptions, game-page stats.
  const words = ruleWith('.blurb,.modal p,.modal li');
  assert.match(words, /user-select:text/);
  for (const s of ['.toast', '.err', '.path', '.set-row .k span']) assert.ok(words.includes(s), s);
  // The rest of what gets copied: settings labels (a source's name and URL ride in one),
  // source notes, game-page notes and download names.
  const more = ruleWith('body:not(.tv-on) :is(.set-row .k b');
  assert.match(more, /user-select:text/);
  for (const s of ['.src-note .src-tx', '.gp-note span', '.dl-row .mid b', '.gp-name h1']) assert.ok(more.includes(s), s);
  assert.match(more, /body:not\(\.tv-on\)/, 'Big Picture keeps its own no-selection rule (tv.css)');
});

test('the interactive chrome stays unselectable: bar and drag strip, buttons, tiles, tabs, segments, pins', () => {
  const chrome = ruleWith('body:not(.tv-on) :is(.side');
  assert.match(chrome, /user-select:none/);
  for (const s of ['.side', '.btn', '.tile', '.poster', '.tabs', '.seg', '.pins', '.pin']) {
    assert.ok(chrome.includes(s), s);
  }
});

// --- The right-click handler, run for real ---------------------------------------------

function handler() {
  const start = app.indexOf("document.addEventListener('contextmenu'");
  assert.ok(start >= 0, 'contextmenu handler');
  let i = app.indexOf('{', start), depth = 0;
  for (; i < app.length; i++) {
    if (app[i] === '{') depth++;
    if (app[i] === '}' && --depth === 0) break;
  }
  return app.slice(start, i + 1);
}

function rig({ tv = false, selection = null } = {}) {
  const calls = { prevent: false, menus: [], games: [] };
  const c = vm.createContext({
    document: {
      addEventListener: (ev, fn) => { c.__fn = fn; },
      querySelector: () => null,
      body: { classList: { contains: (s) => tv && s === 'tv-on' } },
    },
    window: { getSelection: () => selection },
    S: { library: {} },
    t: (s) => s, esc: (s) => String(s),
    byId: (id) => (id === 'g1' ? { id } : null),
    menu: (at, items) => calls.menus.push(items),
    openGameMenu: (at, id) => calls.games.push(id),
    $$: () => [],
  });
  const copyText = app.match(/^const COPY_TEXT = .*$/m);
  assert.ok(copyText, 'COPY_TEXT selector list');
  vm.runInContext(copyText[0] + handler() + ');\n', c);
  const rightClick = (target) => {
    const e = { target, clientX: 3, clientY: 4, preventDefault() { calls.prevent = true; } };
    c.__fn(e);
    return calls;
  };
  return { calls, rightClick };
}

// closest() answers truthy for the selectors carrying one of the fragments.
const el = (fragments = [], dataset = {}) => ({
  dataset,
  closest: (s) => fragments.some((f) => s.includes(f)) ? { dataset } : null,
});

test('right-click on copyable text keeps the web view menu (no preventDefault, no custom menu)', () => {
  const { calls, rightClick } = rig();
  rightClick(el(['.set-row .k b'])); // a source name/URL in Settings
  assert.equal(calls.prevent, false);
  assert.deepEqual(calls.menus, []);
  assert.deepEqual(calls.games, []);
});

test('right-click on a selection keeps the web view menu, wherever the selection is', () => {
  const target = el([]);
  const selection = { isCollapsed: false, rangeCount: 1, getRangeAt: () => ({ intersectsNode: (n) => n === target }) };
  const { calls, rightClick } = rig({ selection });
  rightClick(target);
  assert.equal(calls.prevent, false);
  assert.deepEqual(calls.menus, []);
});

test('right-click on a game still opens the game menu, and swallows the native one', () => {
  const { calls, rightClick } = rig();
  rightClick(el(['[data-id]'], { id: 'g1' }));
  assert.equal(calls.prevent, true);
  assert.deepEqual(calls.games, ['g1']);
});

test('right-click on plain chrome still gets the short custom menu', () => {
  const { calls, rightClick } = rig();
  rightClick(el([]));
  assert.equal(calls.prevent, true);
  assert.equal(calls.menus.length, 1);
});

test('in Big Picture a right-click is still swallowed, selection or not', () => {
  const target = el(['.set-row .k b']);
  const selection = { isCollapsed: false, rangeCount: 1, getRangeAt: () => ({ intersectsNode: (n) => n === target }) };
  const { calls, rightClick } = rig({ tv: true, selection });
  rightClick(target);
  assert.equal(calls.prevent, true);
  assert.deepEqual(calls.menus, []);
});
