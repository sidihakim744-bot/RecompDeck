// The shell is a column (top bar, then the page under it), so .mainwrap is a flex item
// whose height comes from flexing. Without min-height:0 its automatic minimum is its
// content's height: #main grows to the whole page instead of scrolling inside the
// window, and everything below the fold is clipped with no way to reach it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const css = fs.readFileSync(path.join(__dirname, '..', 'ui/app.css'), 'utf8');

test('the column shell lets the page scroll inside the window', () => {
  const app = css.match(/^#app\{[^}]*\}/m)[0];
  assert.match(app, /flex-direction:column/, 'the top bar sits over the page, in a column');
  const wrap = css.match(/^\.mainwrap\{[^}]*\}/m)[0];
  assert.match(wrap, /flex:1/, 'the wrap takes the height left under the bar');
  assert.match(wrap, /min-height:0/, 'a flexed wrap may shrink below its content, or the page never scrolls');
  const main = css.match(/^main\{[^}]*\}/m)[0];
  assert.match(main, /min-height:0/);
  assert.match(main, /overflow-y:auto/, 'the page itself is the scroller');
});
