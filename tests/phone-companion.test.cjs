// Settings → Phone Companion: whether the server is on, its Start/Stop button, and — while it
// runs — the QR code (only ever the core's own SVG), the pairing link with its copy button, and
// the honest helper text. The real companionGroup/companionAct, with a stubbed core.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8');
const fn = (src, name) => src.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^}`, 'm'))[0];

const esc = (x) => String(x ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const tf = (s, v) => s.replace(/\{(\w+)\}/g, (m, k) => (v && k in v ? v[k] : m));
const flush = () => new Promise((r) => setTimeout(r, 0));

const OFF = { running: false, link: '', qr: '', host: '', port: 0, name: 'Haki PC' };
const ON = { running: true, link: 'http://192.168.1.5:8765/#t=abc123', qr: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 25 25"><rect width="25" height="25"/></svg>', host: '192.168.1.5', port: 8765, name: 'Haki PC' };

// The group and row builders, as pageSettings gives them.
const group = (title, inner, extra = '') => `<section class="set-group"><div class="set-gh"><h3>${title}</h3>${extra}</div>${inner}</section>`;
const row = (b, s, ctl) => `<div class="set-row"><div class="k"><b>${b}</b><span>${s}</span></div>${ctl}</div>`;

function companionCtx(state, more = {}) {
  const c = vm.createContext({
    S: { companion: state, view: 'settings', setTab: 'companion', ...(more.S || {}) },
    t: (s) => s, tf, esc, N_: (s) => s,
    group, row,
    fail: (e) => c.toasts.push({ m: String((e && e.message) || e), bad: true }),
    toast: (m, bad) => c.toasts.push({ m, bad: !!bad }),
    copyText: (s) => { c.copied.push(s); return Promise.resolve(true); },
    ...(more.over || {}),
  });
  c.calls = []; c.sections = []; c.toasts = []; c.copied = [];
  c.stateResult = more.stateResult !== undefined ? more.stateResult : state;
  c.startResult = more.startResult !== undefined ? more.startResult : ON;
  c.throwOn = null;
  c.invoke = (cmd, args) => {
    c.calls.push([cmd, args]);
    if (c.throwOn === cmd) return Promise.reject(new Error(c.throwMsg || 'It could not start.'));
    return Promise.resolve(cmd === 'companion_state' ? c.stateResult : c.startResult);
  };
  c.setSection = (k, fade) => c.sections.push([k, fade]);
  vm.runInContext(fn(app, 'companionGroup') + '\n' + fn(app, 'companionAct') + '\nthis.companionGroup = companionGroup; this.companionAct = companionAct;', c);
  return c;
}

test('the section says whether the server is on, with a Start button while it is off', () => {
  const c = companionCtx(OFF);
  const html = c.companionGroup(group, row);
  assert.match(html, /<h3>Phone Companion<\/h3>/);
  assert.match(html, /<p class="set-note">Off\.<\/p>/);
  assert.match(html, /data-act="companion-start">Start</);
  // Nothing to pair with while it's off: no QR, no link, no helper.
  assert.doesNotMatch(html, /pc-qr/);
  assert.doesNotMatch(html, /Pairing Link/);
  assert.doesNotMatch(html, /Wi-Fi/);
});

test('while it runs: Stop, where it listens, the helper, the QR and the link to copy', () => {
  const c = companionCtx(ON);
  const html = c.companionGroup(group, row);
  assert.match(html, /data-act="companion-stop">Stop</);
  assert.match(html, /<p class="set-note">On at 192\.168\.1\.5:8765\.<\/p>/);
  assert.match(html, /<p class="set-note">Your phone needs to be on the same Wi-Fi network as this PC\. The phone app pairs with the link\.<\/p>/);
  assert.match(html, /<div class="pc-qr" role="img" aria-label="QR Code"><svg xmlns/);
  assert.match(html, /<b>Pairing Link<\/b>/);
  assert.match(html, /<code class="pc-link" dir="ltr">http:\/\/192\.168\.1\.5:8765\/#t=abc123<\/code>/);
  assert.match(html, /data-act="companion-copy" data-link="http:\/\/192\.168\.1\.5:8765\/#t=abc123">Copy</);
});

test('a QR that isn\'t the core\'s SVG never goes in, and an empty one leaves no broken box', () => {
  const empty = companionCtx({ ...ON, qr: '' });
  assert.doesNotMatch(empty.companionGroup(group, row), /pc-qr/);
  const junk = companionCtx({ ...ON, qr: '<div onload="alert(1)"><svg' });
  const html = junk.companionGroup(group, row);
  assert.doesNotMatch(html, /pc-qr/);
  assert.doesNotMatch(html, /onload/);
  // Only what starts as an SVG goes in, as it is.
  const svg = companionCtx({ ...ON, qr: '  <svg viewBox="0 0 1 1"></svg>' });
  assert.match(svg.companionGroup(group, row), /pc-qr" role="img" aria-label="QR Code"><svg viewBox/);
});

test('the link is escaped like everything else', () => {
  const c = companionCtx({ ...ON, link: 'http://x/#t=" onclick="alert(1)' });
  const html = c.companionGroup(group, row);
  assert.doesNotMatch(html, /" onclick="alert/);
  assert.match(html, /&quot; onclick=&quot;alert\(1\)/);
});

test('with no address to name, it simply says it is on', () => {
  const c = companionCtx({ ...ON, host: '', port: 0 });
  assert.match(c.companionGroup(group, row), /<p class="set-note">On\.<\/p>/);
});

test('the state is read once when the section opens, and drawn again with the answer', async () => {
  const c = companionCtx(undefined, { stateResult: ON });
  const html = c.companionGroup(group, row);
  // First draw: nothing read yet, so nothing claimed.
  assert.match(html, /Off\./);
  await flush();
  assert.deepEqual(c.calls, [['companion_state', undefined]]);
  assert.equal(c.S.companion, ON);
  assert.deepEqual(c.sections, [['companion', false]]);
  // With the answer in hand, the section says it is on.
  assert.match(c.companionGroup(group, row), /On at 192\.168\.1\.5:8765\./);
});

test('a state that can\'t be read leaves the section honest, not broken', async () => {
  const c = companionCtx(undefined);
  c.invoke = (cmd) => { c.calls.push([cmd]); return Promise.reject(new Error('It could not be read.')); };
  c.companionGroup(group, row);
  await flush();
  assert.equal(c.S.companion, null);
  assert.match(c.companionGroup(group, row), /Off\./);
});

test('Start and Stop ask the core, keep its answer, and redraw the section', async () => {
  const c = companionCtx(OFF);
  await c.companionAct('companion-start');
  assert.deepEqual(c.calls, [['companion_start', undefined]]);
  assert.equal(c.S.companion, ON);
  assert.deepEqual(c.sections, [['companion', false]]);
  await c.companionAct('companion-stop');
  assert.deepEqual(c.calls.map((x) => x[0]), ['companion_start', 'companion_stop']);
  // Whatever the core answers is what stands: here the stub answers ON to both, so it stays ON.
  assert.equal(c.S.companion, ON);
  const d = companionCtx(ON);
  d.startResult = OFF;
  await d.companionAct('companion-stop');
  assert.equal(d.S.companion, OFF);
});

test('a server that won\'t start is said as it is, and nothing is claimed', async () => {
  const c = companionCtx(OFF);
  c.throwOn = 'companion_start';
  c.throwMsg = 'The port is taken.';
  await c.companionAct('companion-start');
  assert.equal(c.S.companion, OFF);
  assert.deepEqual(c.toasts, [{ m: 'The port is taken.', bad: true }]);
  // The section is still redrawn: whatever the state is, it's shown.
  assert.deepEqual(c.sections, [['companion', false]]);
});

test('copying the pairing link puts it on the clipboard, and says so', async () => {
  const c = companionCtx(ON);
  const line = app.match(/^    case 'companion-copy': .*$/m)[0].replace(/^ *case 'companion-copy': /, '');
  const el = { dataset: { link: ON.link } };
  const run = new Function('el', 'copyText', 'toast', 't', `return (async () => { ${line} })();`);
  await run(el, c.copyText, (m, bad) => c.toasts.push({ m, bad: !!bad }), (s) => s);
  assert.deepEqual(c.copied, [ON.link]);
  assert.deepEqual(c.toasts, [{ m: 'Copied.', bad: false }]);
});
