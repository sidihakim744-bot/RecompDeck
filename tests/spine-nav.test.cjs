// The desktop navigation is the spine: a vertical rail down the window's left edge (brand
// head, sections, pins, foot), beside the page instead of over it. The window buttons keep
// their own drag strip over the page's top corner, the downloads badge stays on its row,
// and every colour comes from the theme tokens, so dark, OLED, light and imported packs
// paint the spine too.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const html = fs.readFileSync(path.join(__dirname, '..', 'ui/index.html'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'ui/app.css'), 'utf8');
const rule = (sel) => css.match(new RegExp('^' + sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\{[^}]*\\}', 'm'))[0];

test('the shell puts the spine beside the page, not over it', () => {
  assert.ok(html.indexOf('id="side"') < html.indexOf('class="mainwrap"'), 'the spine comes first in the row');
  assert.match(rule('#app'), /flex-direction:row/);
  const side = rule('.side');
  assert.match(side, /width:var\(--side-w\)/);
  assert.match(side, /flex-direction:column/);
  assert.match(side, /border-right:1px solid var\(--line\)/);
  assert.match(css, /--side-w:252px/, 'the open spine is a ledger-wide column');
});

test('sections, pins and foot stack down the spine in one scroll column', () => {
  assert.match(rule('.navs'), /flex-direction:column/);
  assert.match(rule('.pins'), /flex-direction:column/);
  assert.match(rule('.side-foot'), /flex-direction:column/);
  assert.match(rule('.side-scroll'), /overflow-y:auto/);
  for (const go of ['home', 'discover', 'library', 'downloads', 'achievements', 'settings']) {
    assert.ok(html.includes(`data-go="${go}"`), go + ' keeps its nav row');
  }
});

test('the downloads badge stays on the Downloads row', () => {
  const row = html.match(/<button[^>]*data-go="downloads"[^>]*>(.*?)<\/button>/s);
  assert.ok(row, 'the Downloads row exists');
  assert.match(row[0], /id="n-dl"/, 'and carries the count the core paints');
});

test('the palette has a row in the foot, with its shortcut showing', () => {
  assert.match(html, /data-act="palette"[^>]*aria-keyshortcuts="Control\+K"/);
  assert.match(html, /<kbd class="pal-kbd lbl"[^>]*>Ctrl\+K<\/kbd>/);
  assert.ok(html.indexOf('data-act="palette"') < html.indexOf('data-act="tv"'), 'the palette sits above Big Picture in the foot');
});

test('folding still works: the rail is the 76px icon column, labels gone', () => {
  assert.match(css, /\.side\.mini,\.side\.auto\{--side-w:76px\}/);
  assert.match(css, /\.side:is\(\.mini,\.auto\) \.lbl,\.side:is\(\.mini,\.auto\) \.wm\{display:none\}/);
  assert.match(html, /id="collapse"/, 'the fold button is still there');
  assert.match(css, /\.side:is\(\.mini,\.auto\) \.nav \.n:not\(:empty\)\{top:5px;right:5px;left:auto\}/,
    'a count pins to the icon corner in the rail');
});

test('the active section is the amber left segment of the spine', () => {
  assert.match(css, /\.nav\.on\{background:var\(--card2\);box-shadow:inset 3px 0 0 var\(--cyan\)\}/);
  assert.match(css, /\.side::before\{content:"";position:absolute;top:0;left:0;width:3px;height:72px;background:var\(--cyan\)/,
    'the spine carries the signal segment down its head');
});

test('window dragging keeps its strip, and the bar above the page stays click-through', () => {
  const bar = rule('.topbar');
  assert.match(bar, /top:0/, 'the bar lives over the page top corner now, not over a tab row');
  assert.match(bar, /height:var\(--shell-h\)/);
  assert.match(bar, /pointer-events:none/);
  assert.match(rule('.side'), /border-right/);
  assert.match(html, /<div class="brand" data-tauri-drag-region>/, 'the spine head drags the window too');
});

test('sticky page furniture clears the window-button strip', () => {
  for (const sel of ['.set-nav', '.gp-actionrow', '.cz-left']) {
    assert.match(css, new RegExp('^' + sel.replace('.', '\\.') + '\\{top:calc\\(var\\(--shell-h\\) \\+ [68]px\\)\\}', 'm'), sel);
  }
});

test('the spine is painted by the theme tokens a pack can replace', () => {
  assert.match(rule('.side'), /background:var\(--side\)/);
  assert.match(css, /\.nav\.on\{background:var\(--card2\)/);
  assert.match(css, /\.nav\.on svg\{color:var\(--cyan\)\}/);
  assert.match(css, /body\.oled\{--bg:#000;--bg2:#000;--side:#000/, 'OLED still repaints the spine surface');
});

test('the palette is a sheet over the page, square-headed like the catalogue', () => {
  assert.match(css, /\.palette-scrim\{place-items:start center/);
  assert.match(css, /\.pal-head::before\{content:"";flex:none;width:7px;height:7px;background:var\(--cyan\)\}/);
  assert.match(css, /\.pal-row\.on\{background:var\(--card2\);color:var\(--ink\);box-shadow:inset 3px 0 0 var\(--cyan\)\}/);
});
