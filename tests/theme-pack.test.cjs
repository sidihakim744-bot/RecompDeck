// Imported theme packs (Settings → Appearance): a closed JSON format of named colours, checked
// for shape and contrast before paintTheme is allowed to set any of it. These run the pack
// validation and paintTheme from app.js in a sandbox with stand-ins for the settings store.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8');
const from = app.indexOf('// Theme packs:');
const to = app.indexOf("// Big Picture's FPS counter");
assert.ok(from > 0 && to > from, 'theme pack block and paintTheme found in app.js');

function makeStyle() {
  const props = new Map();
  return {
    setProperty: (k, v) => props.set(k, v),
    removeProperty: (k) => props.delete(k),
    getPropertyValue: (k) => props.get(k) || '',
  };
}

function packContext() {
  const classes = new Set();
  const scales = [];
  const saves = [];
  const toasts = [];
  const rootStyle = makeStyle();
  const ctx = {
    UI_SCALES: [0.9, 1, 1.1, 1.25, 1.5],
    // A preview lives only in Appearance, so the harness starts there.
    S: { settings: { ui: {} }, view: 'settings', setTab: 'look' },
    document: {
      body: { style: makeStyle(), classList: {
        toggle: (k, on) => { if (on) classes.add(k); else classes.delete(k); },
        contains: (k) => classes.has(k),
      } },
      documentElement: { style: rootStyle },
    },
    t: (s) => s,
    tf: (s, v) => s.replace(/\{(\w+)\}/g, (m, k) => (k in v ? v[k] : m)),
    toast: (msg, bad) => toasts.push({ msg, bad: !!bad }),
    render: () => {},
    setUiScale: async (v) => { scales.push(v); ctx.S.settings.ui.ui_scale = v; },
    saveUi: async (patch) => { saves.push({ ...patch }); Object.assign(ctx.S.settings.ui, patch); },
    TextEncoder,
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(app.slice(from, to) +
    '\n;globalThis.__tp = { validateThemePack, themePackText, themePackColor, themePackContrast, storedThemePack, activeThemePack, applyThemePack, importThemePackFile, paintTheme, previewThemeAccent, previewThemePack, discardThemePreview, keepThemePreview, themePreviewPack, previewState: () => themePreview, THEME_PACK_MAX };', ctx);
  return { tp: ctx.__tp, ctx, rootStyle, classes, scales, saves, toasts, ui: () => ctx.S.settings.ui };
}

// A light pack on its own colours: every checked pair clears its bar.
const PAPER = {
  name: 'Paper',
  version: '1.0',
  colors: { bg: '#F7F2E7', card: '#F7F2E7', card2: '#F1EAD9', ink: '#211A10', muted: '#5C5342', dim: '#6B6152', accent: '#856000', accInk: '#F7F2E7' },
  radius: 4,
  fontScale: 1.25,
};

test('a valid pack is normalised: rgb() to hex, short hex widened', () => {
  const { tp } = packContext();
  assert.equal(tp.themePackColor('rgb(17, 34, 51)'), '#112233');
  assert.equal(tp.themePackColor('#abc'), '#AABBCC');
  const r = tp.validateThemePack({ name: ' Mine ', colors: { bg: 'rgb(18, 16, 14)', ink: '#f3ead3' } });
  assert.equal(r.error, undefined);
  assert.equal(r.pack.name, 'Mine');
  assert.equal(r.pack.colors.bg, '#12100E');
  const full = tp.validateThemePack(PAPER);
  assert.equal(full.error, undefined);
  assert.deepEqual(full.pack.colors.accent, '#856000');
});

test('contrast is the WCAG ratio, and the built-in dark colours pass their own pairs', () => {
  const { tp } = packContext();
  assert.ok(Math.abs(tp.themePackContrast('#000000', '#FFFFFF') - 21) < 0.01);
  assert.equal(tp.themePackContrast('#12100E', '#12100E'), 1);
});

test('a valid pack is applied: variables set, choice persisted, text size through the setting', async () => {
  const { tp, rootStyle, classes, scales, ui } = packContext();
  const { pack } = tp.validateThemePack(PAPER);
  await tp.applyThemePack(pack);
  assert.equal(ui().theme, 'pack');
  assert.deepEqual(ui().theme_pack, pack);
  assert.equal(rootStyle.getPropertyValue('--bg'), '#F7F2E7');
  assert.equal(rootStyle.getPropertyValue('--cyan'), '#856000');
  assert.equal(rootStyle.getPropertyValue('--grad'), '#856000');
  assert.equal(rootStyle.getPropertyValue('--r'), '4px');
  assert.equal(rootStyle.getPropertyValue('--pack-tvrgb'), '247,242,231');
  assert.equal(rootStyle.getPropertyValue('--pack-tvinkrgb'), '33,26,16');
  assert.ok(classes.has('theme-pack'));
  assert.deepEqual(scales, [1.25]);
});

test('importing a file previews it once its size and contents check out, saving nothing', async () => {
  const { tp, rootStyle, saves, scales, toasts, ui } = packContext();
  await tp.importThemePackFile({ size: 200, text: async () => JSON.stringify(PAPER) });
  // Shown like the saved theme, but nothing is persisted and no text size is taken yet.
  assert.equal(ui().theme, undefined);
  assert.equal(ui().theme_pack, undefined);
  assert.deepEqual(saves, []);
  assert.deepEqual(scales, []);
  assert.equal(rootStyle.getPropertyValue('--bg'), '#F7F2E7');
  assert.equal(rootStyle.getPropertyValue('--cyan'), '#856000');
  assert.equal(tp.themePreviewPack().name, 'Paper');
  assert.deepEqual(toasts, []);
});

test('an unknown top-level key refuses the pack', () => {
  const { tp } = packContext();
  const r = tp.validateThemePack({ ...PAPER, css: 'body{background:red}' });
  assert.equal(r.error.code, 'unknown-key');
  assert.equal(r.error.key, 'css');
});

test('an unknown colour name refuses the pack', () => {
  const { tp } = packContext();
  const r = tp.validateThemePack({ name: 'X', colors: { background: '#FFFFFF' } });
  assert.equal(r.error.code, 'unknown-color');
  assert.equal(r.error.key, 'background');
});

test('a value that is not a plain colour refuses the pack', () => {
  const { tp } = packContext();
  for (const v of ['url(evil.png)', '#112233; background:url(x)', 'expression(alert(1))', 'red', '#12345', 'rgb(999, 0, 0)', 'rgba(1,2,3,.5)', 'var(--bg)', 42]) {
    const r = tp.validateThemePack({ name: 'X', colors: { bg: v, ink: '#211A10', muted: '#5C5342', accent: '#856000', accInk: '#F7F2E7' } });
    assert.equal(r.error && r.error.code, 'color-value', JSON.stringify(v));
  }
});

test('text that cannot be read on its background refuses the pack, with the pair named', () => {
  const { tp } = packContext();
  const r = tp.validateThemePack({ name: 'X', colors: { bg: '#FFFFFF', ink: '#EEEEEE' } });
  assert.equal(r.error.code, 'contrast');
  assert.equal(r.error.fg, 'ink');
  assert.equal(r.error.bg, 'bg');
  assert.ok(Number(r.error.ratio) < 4.5);
});

test('words on the accent button are held to the text bar too', () => {
  const { tp } = packContext();
  const r = tp.validateThemePack({ name: 'X', colors: { accent: '#856000', accInk: '#7A5A00' } });
  assert.equal(r.error.code, 'contrast');
  assert.equal(r.error.fg, 'accInk');
  assert.equal(r.error.bg, 'accent');
});

test('a file over 16 KB is refused on its size, before it is parsed', async () => {
  const { tp, toasts, ui } = packContext();
  assert.equal(tp.themePackText(' '.repeat(tp.THEME_PACK_MAX + 1)).error.code, 'size');
  await tp.importThemePackFile({ size: tp.THEME_PACK_MAX + 1, text: async () => { throw new Error('must not be read'); } });
  assert.equal(ui().theme, undefined);
  assert.equal(toasts[0].bad, true);
  assert.match(toasts[0].msg, /too big/);
});

test('invalid JSON, a missing name and off-scale radius or text size refuse the pack', () => {
  const { tp } = packContext();
  assert.equal(tp.themePackText('{oops').error.code, 'json');
  assert.equal(tp.validateThemePack({ colors: { bg: '#000000' } }).error.code, 'name');
  assert.equal(tp.validateThemePack({ name: 'X', colors: { bg: '#000000' }, radius: 7 }).error.code, 'radius');
  assert.equal(tp.validateThemePack({ name: 'X', colors: { bg: '#000000' }, fontScale: 2 }).error.code, 'font-scale');
  assert.equal(tp.validateThemePack({ name: 'X', colors: {} }).error.code, 'colors');
});

test('picking a built-in theme again clears the pack colours', async () => {
  const { tp, ctx, rootStyle, classes } = packContext();
  await tp.applyThemePack(tp.validateThemePack(PAPER).pack);
  assert.equal(rootStyle.getPropertyValue('--bg'), '#F7F2E7');
  Object.assign(ctx.S.settings.ui, { theme: 'light', oled: false });
  tp.paintTheme();
  assert.equal(rootStyle.getPropertyValue('--bg'), '');
  assert.equal(rootStyle.getPropertyValue('--cyan'), '');
  assert.equal(rootStyle.getPropertyValue('--pack-tvrgb'), '');
  assert.ok(!classes.has('theme-pack'));
  assert.ok(classes.has('light'));
  // The pack stays stored, ready to pick again.
  assert.equal(tp.storedThemePack(ctx.S.settings.ui).name, 'Paper');
});

test('the persisted choice survives: stored pack re-checked on read, active only while picked', async () => {
  const { tp, ctx } = packContext();
  const pack = tp.validateThemePack(PAPER).pack;
  await tp.applyThemePack(pack);
  assert.deepEqual(tp.activeThemePack(ctx.S.settings.ui), pack);
  Object.assign(ctx.S.settings.ui, { theme: 'dark' });
  assert.equal(tp.activeThemePack(ctx.S.settings.ui), null);
  assert.deepEqual(tp.storedThemePack(ctx.S.settings.ui), pack);
  // A settings file edited by hand gets the same rejection as an import.
  ctx.S.settings.ui.theme_pack = { name: 'Evil', colors: { bg: 'url(x)' } };
  ctx.S.settings.ui.theme = 'pack';
  assert.equal(tp.storedThemePack(ctx.S.settings.ui), null);
  assert.equal(tp.activeThemePack(ctx.S.settings.ui), null);
});

// Preview (Settings → Appearance): shown like the saved theme, saved by nobody. The accent
// picker and an imported pack arm it; Save / Keep Theme persist it; Discard, another section
// and leaving the page put the saved theme back (paintTheme drops a preview outside Appearance,
// which every navigation redraw reaches).

test('the accent picker previews live: variables set, nothing saved, saved accent kept', () => {
  const { tp, ctx, rootStyle, saves, ui } = packContext();
  Object.assign(ctx.S.settings.ui, { accent: '#112233' });
  tp.paintTheme();
  assert.equal(rootStyle.getPropertyValue('--cyan'), '#112233');
  assert.equal(tp.previewThemeAccent('#AABBCC'), true);
  // Exactly the two variables a saved accent sets, and no saveUi at all.
  assert.equal(rootStyle.getPropertyValue('--cyan'), '#AABBCC');
  assert.equal(rootStyle.getPropertyValue('--grad'), '#AABBCC');
  assert.deepEqual(saves, []);
  assert.equal(ui().accent, '#112233');
  assert.equal(tp.previewState().kind, 'accent');
  assert.equal(tp.previewState().accent, '#AABBCC');
  // A redraw on the same page keeps the preview.
  tp.paintTheme();
  assert.equal(rootStyle.getPropertyValue('--cyan'), '#AABBCC');
  // A value a colour picker cannot produce previews nothing.
  assert.equal(tp.previewThemeAccent('red'), false);
  assert.equal(rootStyle.getPropertyValue('--cyan'), '#AABBCC');
});

test('saving an accent preview persists it like the Save button', async () => {
  const { tp, ctx, rootStyle, saves, ui } = packContext();
  Object.assign(ctx.S.settings.ui, { accent: '#112233' });
  tp.previewThemeAccent('#AABBCC');
  assert.equal(await tp.keepThemePreview(), '#AABBCC');
  assert.deepEqual(saves, [{ accent: '#AABBCC' }]);
  assert.equal(ui().accent, '#AABBCC');
  assert.equal(tp.previewState(), null);
  assert.equal(rootStyle.getPropertyValue('--cyan'), '#AABBCC');
});

test('leaving the page restores the saved theme: navigation drops an accent preview', () => {
  const { tp, ctx, rootStyle } = packContext();
  Object.assign(ctx.S.settings.ui, { accent: '#112233' });
  tp.previewThemeAccent('#AABBCC');
  assert.equal(rootStyle.getPropertyValue('--cyan'), '#AABBCC');
  // Navigation redraws through paintTheme off-page, which drops the preview.
  ctx.S.view = 'home';
  tp.paintTheme();
  assert.equal(tp.previewState(), null);
  assert.equal(rootStyle.getPropertyValue('--cyan'), '#112233');
});

test('a pack preview then Discard restores the saved theme and applies no text size', async () => {
  const { tp, ctx, rootStyle, classes, saves, scales, ui } = packContext();
  Object.assign(ctx.S.settings.ui, { accent: '#112233' });
  tp.paintTheme();
  tp.previewThemePack(tp.validateThemePack(PAPER).pack);
  assert.equal(rootStyle.getPropertyValue('--bg'), '#F7F2E7');
  assert.deepEqual(scales, []);
  assert.equal(tp.discardThemePreview(), true);
  assert.equal(tp.previewState(), null);
  assert.equal(rootStyle.getPropertyValue('--bg'), '');
  assert.equal(rootStyle.getPropertyValue('--cyan'), '#112233');
  assert.equal(rootStyle.getPropertyValue('--pack-tvrgb'), '');
  assert.ok(!classes.has('theme-pack'));
  assert.deepEqual(saves, []);
  assert.deepEqual(scales, []);
  assert.equal(ui().theme, undefined);
  // Discarding again has nothing to do.
  assert.equal(tp.discardThemePreview(), false);
});

test('a pack preview then Keep Theme persists through the pack door, text size included', async () => {
  const { tp, rootStyle, saves, scales, ui } = packContext();
  const pack = tp.validateThemePack(PAPER).pack;
  tp.previewThemePack(pack);
  assert.deepEqual(saves, []);
  assert.deepEqual(await tp.keepThemePreview(), pack);
  assert.equal(ui().theme, 'pack');
  assert.deepEqual(ui().theme_pack, pack);
  assert.equal(saves[0].theme, 'pack');
  assert.equal(saves[0].theme_pack, pack);
  assert.deepEqual(scales, [1.25]);
  assert.equal(tp.previewState(), null);
  assert.equal(rootStyle.getPropertyValue('--bg'), '#F7F2E7');
});

test('no modal, no orphan: leaving Appearance by any exit restores a pack preview', () => {
  const { tp, ctx, rootStyle, classes } = packContext();
  // The preview is inline (Keep/Discard in the row), so Escape and outside clicks, which close
  // modals without calling their handler, never get near it. Every real exit leaves Appearance:
  // another Settings section (setSection discards there) or another page (this redraw).
  tp.previewThemePack(tp.validateThemePack(PAPER).pack);
  assert.equal(rootStyle.getPropertyValue('--bg'), '#F7F2E7');
  ctx.S.setTab = 'general';
  tp.paintTheme();
  assert.equal(tp.previewState(), null);
  assert.equal(rootStyle.getPropertyValue('--bg'), '');
  assert.ok(!classes.has('theme-pack'));
});

test('an accent preview over a kept pack recolours the accent only; Discard gives the pack back', async () => {
  const { tp, rootStyle } = packContext();
  await tp.applyThemePack(tp.validateThemePack(PAPER).pack);
  assert.equal(rootStyle.getPropertyValue('--cyan'), '#856000');
  tp.previewThemeAccent('#112233');
  assert.equal(rootStyle.getPropertyValue('--cyan'), '#112233');
  assert.equal(rootStyle.getPropertyValue('--grad'), '#112233');
  assert.equal(rootStyle.getPropertyValue('--bg'), '#F7F2E7');
  tp.discardThemePreview();
  assert.equal(rootStyle.getPropertyValue('--cyan'), '#856000');
  assert.equal(rootStyle.getPropertyValue('--bg'), '#F7F2E7');
});
