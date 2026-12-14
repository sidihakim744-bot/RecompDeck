// .topbar is a transparent overlay (z-40) over the whole top row. If the bar itself carries
// data-tauri-drag-region and pointer-events:auto, it intercepts every mouse click on the tab
// row underneath (.side, z-30) — the tabs look fine but no real click ever reaches them.
// Window dragging belongs on a narrow strip inside the space .side already reserves on the
// right for the window buttons (its padding-right), never on the bar itself.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const html = fs.readFileSync(path.join(__dirname, '..', 'ui/index.html'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'ui/app.css'), 'utf8');

test('.topbar itself is not a window drag region', () => {
  const tag = html.match(/<div class="topbar"[^>]*>/)[0];
  assert.doesNotMatch(tag, /data-tauri-drag-region/, 'the whole bar must not drag the window');
  assert.doesNotMatch(css, /\.topbar\[[^\]]*\]\{[^}]*pointer-events:auto/,
    'no rule may make the bar itself receive clicks');
  const bar = css.match(/^\.topbar\{[^}]*\}/m)[0];
  assert.match(bar, /pointer-events:none/, 'the bar stays click-through; only its children take clicks');
});

test('a dedicated drag strip sits inside .topbar, before the window buttons', () => {
  const strip = html.match(/<[^>]*class="topdrag"[^>]*data-tauri-drag-region[^>]*>/);
  assert.ok(strip, 'the drag strip carries data-tauri-drag-region');
  const barAt = html.indexOf('<div class="topbar"');
  const stripAt = html.indexOf(strip[0]);
  const winAt = html.indexOf('class="win"');
  assert.ok(barAt < stripAt && stripAt < winAt, 'the strip is a .topbar child placed before .win');
});

test('the drag strip is anchored right and no wider than the space reserved for .win', () => {
  const strip = css.match(/^\.topdrag\{[^}]*\}/m)[0];
  assert.match(strip, /position:absolute/);
  assert.match(strip, /(?:^|;)right:0(?:;|$)/, 'anchored to the right edge, over the .win reservation');
  assert.match(strip, /(?:^|;)top:0(?:;|$)/);
  assert.match(strip, /height:100%/, 'full bar height, like the strip it replaces');
  const width = Number(strip.match(/width:(\d+)px/)[1]);
  assert.ok(width <= 138, `strip width ${width}px must fit the 138px .side padding-right reservation`);
  // .side shrinks that reservation at narrow widths; the strip must shrink with it so it
  // never reaches left over the visible tab-row buttons.
  assert.match(css, /\.topdrag\{width:126px\}/, 'strip follows the 126px reservation at <=1100px');
  assert.match(css, /\.topdrag\{width:118px\}/, 'strip follows the 118px reservation at <=760px');
});

test('the window buttons stay above the drag strip', () => {
  assert.match(css, /^\.topbar>\*\{[^}]*pointer-events:auto/m, 'children of the bar still take clicks');
  assert.match(css, /^\.win\{[^}]*position:relative/m,
    '.win is positioned (and later in the DOM than the strip), so it paints above the strip');
});
