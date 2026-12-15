const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const tv = fs.readFileSync(path.join(__dirname, '../ui/tv.js'), 'utf8');
const fn = (src, name) => src.match(new RegExp(`^  (?:async )?function ${name}\\([^]*?^  }`, 'm'))[0];

// The start-up picture, as boot() leaves it: faded out by its .out animation, still in the
// stage until the first page replaces it.
function bootEl() {
  return {
    removed: false,
    out: false,
    classList: { add(c) { this.el.out = c === 'out'; }, el: null },
    remove() { this.removed = true; },
  };
}

function bootContext(draw) {
  const el = bootEl();
  el.classList.el = el;
  const timers = [];
  const c = vm.createContext({
    S: { news: true, settings: { ui: {}, data_asked: true, setup_done: false }, library: {} },
    TV: { on: true, booting: true, view: 'home', back: [] },
    root: { innerHTML: '' },
    $: (sel) => (sel === '.tv-boot' ? el : null),
    sfx: () => {},
    fit: () => {},
    loadNews: () => {},
    draw,
    esc: String,
    t: (s) => s,
    setTimeout: (f) => { timers.push(f); return timers.length; },
    timers,
    el,
  });
  c.window = c;
  vm.runInContext(fn(tv, 'boot'), c);
  return c;
}

test('a first draw that fails still takes the faded start-up picture out of the stage', () => {
  const c = bootContext(() => { throw new Error('the first page failed'); });
  c.boot();
  assert.equal(c.timers.length, 1, 'the start-up wait is scheduled');
  c.timers[0]();
  assert.equal(c.el.out, true, 'the picture fades out');
  assert.equal(c.timers.length, 2, 'the first page is scheduled after the fade');
  // Before the fix the throw left the faded picture in the stage for good: a black screen.
  assert.throws(() => c.timers[1](), /the first page failed/);
  assert.equal(c.el.removed, true, 'the start-up picture is removed even when the draw fails');
  assert.equal(c.TV.booting, false, 'starting up is over');
});

test('a first draw that works leaves no start-up picture behind either', () => {
  const c = bootContext(() => {});
  c.boot();
  c.timers[0]();
  c.timers[1]();
  assert.equal(c.TV.booting, false);
  assert.equal(c.TV.view, 'home');
});

// A controller press, on a page whose start-up picture lingered (TV.booting over, the faded
// element still there): B must reach back() and offer the way out, not be swallowed.
function pressContext(booting) {
  const calls = [];
  const stale = { classList: { add() {} } };
  const c = vm.createContext({
    TV: { on: true, booting, view: 'home', back: [], sheet: null, sort: null },
    root: {},
    document: { querySelectorAll: () => [] },
    $: (sel) => (sel === '.tv-boot' ? stale : null),
    focused: () => null,
    sfx: () => {},
    sheet: (title) => calls.push(title),
    android: () => false,
    touchHere: () => true,
    t: (s) => s,
    calls,
  });
  vm.runInContext(fn(tv, 'back') + fn(tv, 'press'), c);
  return c;
}

test('after start-up, B reaches the leave offer even if a start-up picture lingers', () => {
  const c = pressContext(false);
  c.press('b');
  assert.deepEqual(c.calls, ['Leave Big Picture mode']);
});

test('while still starting up, presses are still waited out', () => {
  const c = pressContext(true);
  c.press('b');
  assert.deepEqual(c.calls, []);
});
