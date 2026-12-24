// The command palette (Ctrl+K) on the desktop: it opens from the real keyboard handler,
// filters the window's own commands and the catalog already in memory, moves with the
// arrows, runs the row it shows, and gives the focus back when it closes. Every command
// must land on a function the window already had (go, checkAll, enterTV, the Settings
// sources rows) — the palette invents no road to the core.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const app = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8');

const SKY_RACER = { id: 'sky-racer', name: 'Sky Racer', game: 'Sky Racer', stars: 9 };
const SKYBORN = { id: 'skyborn', name: 'Skyborn', game: 'Skyborn', stars: 50 };

class FakeEl {
  constructor() {
    const set = new Set();
    this.classList = { add: (c) => set.add(c), remove: (c) => set.delete(c), contains: (c) => set.has(c), toggle: (c, on) => (on ? set.add(c) : set.delete(c)) };
    this.dataset = {};
    this.handlers = {};
    this.removed = false;
    this.focused = false;
    this.clicked = false;
    this.value = '';
    this.innerHTML = '';
    this.isConnected = true;
  }
  addEventListener(type, fn) { (this.handlers[type] = this.handlers[type] || []).push(fn); }
  fire(type, e) { for (const fn of this.handlers[type] || []) fn(e); }
  remove() { this.removed = true; }
  focus() { this.focused = true; }
  select() {}
  setAttribute() {}
  click() { this.clicked = true; }
}

function paletteContext() {
  const calls = [];
  const rec = (name) => (...args) => { calls.push([name, ...args]); };
  const prevEl = new FakeEl();
  const input = new FakeEl();
  const list = new FakeEl();
  const srcField = new FakeEl();
  const registryBtn = new FakeEl();
  const main = new FakeEl();
  const moCbs = [];
  const state = { scrim: null };
  const fields = {
    '#palette-q': input,
    '#palette-list': list,
    '#src-url': srcField,
    '#registry-q-all': new FakeEl(),
    '[data-act="registry-search-all"]': registryBtn,
    '#main': main,
  };
  const docHandlers = {};
  const ctx = {
    console,
    setTimeout: (fn) => { fn(); return 0; },
    clearTimeout: () => {},
    t: (x) => x,
    tf: (s, v) => s.replace(/\{(\w+)\}/g, (m, k) => (k in v ? v[k] : m)),
    tn: (n, one, many) => (n === 1 ? one : many).replace('{n}', n),
    SEARCH: '<svg></svg>',
    S: {
      cat: {}, q: '', view: 'home', arg: null, back: [], settings: { ui: {} },
      library: {}, registries: [{ enabled: true }], sources: [],
    },
    visible: () => [SKY_RACER, SKYBORN],
    byId: (id) => ({ 'sky-racer': SKY_RACER, skyborn: SKYBORN }[id] || null),
    go: rec('go'),
    checkAll: rec('checkAll'),
    // Like the real one: landing on a section puts Settings there.
    setSection: (k) => { calls.push(['setSection', k]); ctx.S.setTab = k; ctx.S.view = 'settings'; },
    shortcutsModal: rec('shortcutsModal'),
    focusSearch: rec('focusSearch'),
    closeMenu: () => {},
    stickPanel: () => {},
    back: () => {},
    refreshList: () => {},
    invoke: (cmd) => { calls.push(['invoke', cmd]); throw new Error('the palette must not call the core itself'); },
    SU: { el: null },
    $: (sel) => (sel === '.palette-scrim' ? (state.scrim && !state.scrim.removed ? state.scrim : null) : (fields[sel] || null)),
    $$: () => [],
    document: {
      body: { classList: { contains: () => false } },
      activeElement: prevEl,
      contains: (el) => !el.removed,
      querySelectorAll: () => [],
      addEventListener: (type, fn) => { (docHandlers[type] = docHandlers[type] || []).push(fn); },
    },
    MutationObserver: class {
      constructor(cb) { this.cb = cb; moCbs.push(cb); }
      observe() {}
      disconnect() {}
    },
    modal: (html, onClick, label) => {
      calls.push(['modal', label]);
      const s = new FakeEl();
      s.innerHTML = html;
      state.scrim = s;
      return s;
    },
  };
  ctx.window = { enterTV: rec('enterTV') };
  // paletteItems gates its "Achievements" row behind get_state's "server" (net.rs). These tests
  // run with a server present so the palette lists what it always did (server-off is in
  // server-off.test.cjs).
  ctx.serverOn = () => true;
  vm.createContext(ctx);
  // The real accent folding and the palette block itself, as shipped.
  vm.runInContext(app.slice(app.indexOf('const fold ='), app.indexOf('window.fold = fold;') + 'window.fold = fold;'.length), ctx);
  vm.runInContext(app.match(/^const esc = .*$/m)[0], ctx);
  const palStart = app.indexOf('// ---------- the command palette');
  const palEnd = app.indexOf('window.openPalette = openPalette;', palStart) + 'window.openPalette = openPalette;'.length;
  vm.runInContext(app.slice(palStart, palEnd), ctx);
  // The real document keydown handler (the one right after focusSearch).
  const keyStart = app.indexOf("document.addEventListener('keydown', (e) => {", app.indexOf('function focusSearch()'));
  const keyEnd = app.indexOf("document.addEventListener('mouseup'", keyStart);
  vm.runInContext(app.slice(keyStart, keyEnd), ctx);
  const key = (props) => {
    const e = Object.assign({ preventDefault() { this.prevented = true; }, target: { closest: () => null } }, props);
    for (const fn of docHandlers.keydown || []) fn(e);
    return e;
  };
  const openWithCtrlK = () => key({ key: 'k', ctrlKey: true });
  return { ctx, calls, input, list, prevEl, srcField, registryBtn, state, moCbs, key, openWithCtrlK, fields };
}

test('Ctrl+K opens the palette over the modal pattern, listing places and actions', () => {
  const h = paletteContext();
  h.openWithCtrlK();
  assert.ok(h.state.scrim, 'a scrim opened');
  assert.match(h.list.innerHTML, /Home/);
  assert.match(h.list.innerHTML, /Library/);
  assert.match(h.list.innerHTML, /Check for Updates/);
  assert.match(h.state.scrim.innerHTML, /aria-label="Command Palette"/);
  assert.equal(h.input.focused, true, 'the field takes the focus');
});

test('Ctrl+F still goes straight to the catalog search', () => {
  const h = paletteContext();
  h.key({ key: 'f', ctrlKey: true });
  assert.deepEqual(h.calls.filter((c) => c[0] === 'focusSearch').length, 1);
  assert.equal(h.calls.some((c) => c[0] === 'modal'), false, 'no palette opened');
});

test('typing filters commands, and a miss leaves only searching the catalog', () => {
  const h = paletteContext();
  const titles = (q) => vm.runInContext(`paletteItems(${JSON.stringify(q)}).map((i) => i.title)`, h.ctx);
  assert.ok(titles('down').includes('Downloads'));
  assert.ok(!titles('down').includes('Screenshots'));
  assert.ok(titles('sett').includes('Settings'));
  assert.equal(titles('zzzzqq').join('|'), 'Search the Catalog for “zzzzqq”');
});

test('a typed game name finds the game in memory, and Enter opens its page', () => {
  const h = paletteContext();
  const first = vm.runInContext("paletteItems('sky ra')[0]", h.ctx);
  assert.equal(first.kind, 'game');
  assert.equal(first.id, 'sky-racer');
  h.openWithCtrlK();
  h.input.value = 'sky ra';
  h.input.fire('input', {});
  const active = vm.runInContext('paletteState.items[paletteState.active]', h.ctx);
  assert.equal(active.id, 'sky-racer');
  h.input.fire('keydown', { key: 'Enter', preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(h.calls.filter((c) => c[0] === 'go'), [['go', 'game', 'sky-racer']]);
});

test('searching the catalog from the palette puts the words in Discover', () => {
  const h = paletteContext();
  h.openWithCtrlK();
  h.input.value = 'metroid thing';
  h.input.fire('input', {});
  const search = vm.runInContext("paletteItems('metroid thing').find((i) => i.section === 'act')", h.ctx);
  assert.match(search.title, /Search the Catalog for/);
  search.run();
  assert.equal(h.ctx.S.q, 'metroid thing');
  assert.deepEqual(h.calls.filter((c) => c[0] === 'go').at(-1), ['go', 'discover']);
});

test('the arrows move the active row and Enter runs it', () => {
  const h = paletteContext();
  h.openWithCtrlK();
  const before = vm.runInContext('paletteState.active', h.ctx);
  h.input.fire('keydown', { key: 'ArrowDown', preventDefault() {}, stopPropagation() {} });
  assert.equal(vm.runInContext('paletteState.active', h.ctx), before + 1);
  h.input.fire('keydown', { key: 'ArrowUp', preventDefault() {}, stopPropagation() {} });
  h.input.fire('keydown', { key: 'ArrowUp', preventDefault() {}, stopPropagation() {} });
  const wrapped = vm.runInContext('paletteState.active === paletteState.items.length - 1', h.ctx);
  assert.equal(wrapped, true, 'wrapping past the first row lands on the last');
  h.input.fire('keydown', { key: 'Enter', preventDefault() {}, stopPropagation() {} });
  assert.ok(h.state.scrim.removed, 'running a row closes the palette');
});

test('Escape closes the palette and the focus goes back where it was', () => {
  const h = paletteContext();
  h.openWithCtrlK();
  h.input.fire('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(h.state.scrim.removed, true);
  for (const cb of h.moCbs) cb();
  assert.equal(h.prevEl.focused, true, 'the element focused before opening is focused again');
});

test('the last game left behind is offered as Continue', () => {
  const h = paletteContext();
  h.ctx.S.back = [{ view: 'game', arg: 'skyborn' }];
  const item = vm.runInContext("paletteItems('').find((i) => i.title.startsWith('Continue'))", h.ctx);
  assert.ok(item, 'a Continue row exists');
  assert.match(item.title, /Skyborn/);
  item.run();
  assert.deepEqual(h.calls.filter((c) => c[0] === 'go'), [['go', 'game', 'skyborn']]);
});

test('every row runs a road the window already had, and none touches the core', () => {
  const h = paletteContext();
  h.ctx.S.back = [{ view: 'game', arg: 'skyborn' }];
  const items = vm.runInContext("paletteItems('').concat(paletteItems('sky ra'))", h.ctx);
  for (const it of items) it.run();
  const names = [...new Set(h.calls.map((c) => c[0]))].sort();
  assert.deepEqual(names.filter((n) => !['go', 'checkAll', 'setSection', 'shortcutsModal', 'enterTV'].includes(n)), [],
    'only existing desktop functions ran: ' + names.join(', '));
  assert.ok(h.calls.some((c) => c[0] === 'checkAll'), 'Check for Updates ran checkAll');
  assert.ok(h.calls.some((c) => c[0] === 'enterTV'), 'Big Picture ran enterTV');
  assert.ok(h.calls.some((c) => c[0] === 'setSection' && c[1] === 'sources'), 'the source commands opened Settings → Sources');
  assert.equal(h.registryBtn.clicked, true, 'Discover Catalogs pressed the real registry search button');
  assert.equal(h.srcField.focused, true, 'Add a Source focused its field');
  assert.equal(h.calls.some((c) => c[0] === 'invoke'), false, 'no backend command was invented');
});

test('no row offers to clean a cache: there is no such command to offer', () => {
  const h = paletteContext();
  const titles = vm.runInContext("paletteItems('').map((i) => i.title)", h.ctx);
  assert.equal(titles.some((t) => /cache/i.test(t)), false);
});
