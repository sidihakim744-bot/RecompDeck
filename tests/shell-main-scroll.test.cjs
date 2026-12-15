// The shell is a row (the spine on the left, then the page beside it), so .mainwrap is a
// flex item whose width comes from flexing. Without min-height:0/min-width:0 on the wrap and
// the page, #main grows to the whole page instead of scrolling inside the window, and
// everything below the fold is clipped with no way to reach it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const css = fs.readFileSync(path.join(__dirname, '..', 'ui/app.css'), 'utf8');

test('the spine shell lets the page scroll inside the window', () => {
  const app = css.match(/^#app\{[^}]*\}/m)[0];
  assert.match(app, /flex-direction:row/, 'the spine sits beside the page, in a row');
  const wrap = css.match(/^\.mainwrap\{[^}]*\}/m)[0];
  assert.match(wrap, /flex:1/, 'the wrap takes the width left beside the spine');
  assert.match(wrap, /min-height:0/, 'a flexed wrap may shrink below its content, or the page never scrolls');
  assert.match(wrap, /min-width:0/, 'a flexed wrap may shrink below its widest row');
  const main = css.match(/^main\{[^}]*\}/m)[0];
  assert.match(main, /min-height:0/);
  assert.match(main, /overflow-y:auto/, 'the page itself is the scroller');
});
