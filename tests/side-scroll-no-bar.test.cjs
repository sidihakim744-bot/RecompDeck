// The top bar's sections and pinned games sit in one row that scrolls sideways when the window
// is narrow. It still scrolls, but shows no bar over its icons.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const css = fs.readFileSync(path.join(__dirname, '..', 'ui/app.css'), 'utf8');

test('the top bar scrolls without a scrollbar over its icons', () => {
  const rule = css.match(/^\.side-scroll\{[^}]*\}/m)[0];
  assert.match(rule, /overflow-x:auto/, 'narrow windows still reach every page');
  assert.match(rule, /scrollbar-width:none/);
  assert.match(css, /^\.side-scroll::-webkit-scrollbar\{display:none\}/m);
});
