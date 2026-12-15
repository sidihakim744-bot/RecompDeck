// The motion contract (Archive system part 8): one short documented scale of durations, tile
// entrances that stop after the twelfth tile so a 2,559-entry catalogue never animates its
// off-screen bulk, progress fills as the only width animations, and every new motion switched
// off under prefers-reduced-motion. These read the stylesheets as written; the behaviour they
// guard (no entrance class on a search redraw, the hero's own auto-advance gates) lives in
// app.js/tv.js and is covered where it already was.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (f) => fs.readFileSync(path.join(__dirname, '../ui', f), 'utf8');
const app = read('app.css'), tv = read('tv.css'), ov = read('overlay.css'), media = read('media-art.css'), toast = read('toast.css');
const stripComments = (s) => s.replace(/\/\*[^]*?\*\//g, '');

// Everything inside the prefers-reduced-motion blocks of one stylesheet, braces balanced.
function reducedBlocks(css) {
  const out = [];
  const re = /@media\s*\(prefers-reduced-motion:reduce\)/g;
  let m;
  while ((m = re.exec(css))) {
    let depth = 0, i = css.indexOf('{', m.index);
    const start = i;
    for (; i < css.length; i++) {
      if (css[i] === '{') depth++;
      else if (css[i] === '}' && --depth === 0) break;
    }
    out.push(css.slice(start + 1, i));
  }
  return out.join('\n');
}
// The part-8 motion section appended at the end of a stylesheet ('' when it is not there yet).
const part8 = (css) => {
  const i = css.lastIndexOf('Archive system, part 8');
  return i < 0 ? '' : stripComments(css.slice(i));
};
const msOf = (s) => [...s.matchAll(/(\d+)ms/g)].map((m) => Number(m[1]));

test('the motion tokens are the documented short scale', () => {
  assert.match(app, /--dur-press:120ms/, 'presses and hovers');
  assert.match(app, /--dur-open:180ms/, 'openings');
  assert.match(app, /--dur-page:240ms/, 'page entrances');
  assert.match(app, /--dur-hero:320ms/, 'the hero ceiling');
});

test('no new duration in the desktop motion section passes the hero ceiling', () => {
  const p8 = part8(app);
  assert.ok(p8, 'app.css carries a part-8 motion section');
  for (const n of msOf(p8)) assert.ok(n <= 320, `${n}ms is past the 320ms ceiling`);
  for (const m of p8.matchAll(/animation-duration:([\d.]+)s(?![a-z])/g)) assert.ok(Number(m[1]) <= 0.32, m[0]);
});

test('no new duration in the Big Picture motion section passes the calm panel step', () => {
  const p8 = part8(tv);
  assert.ok(p8, 'tv.css carries a part-8 motion section');
  for (const n of msOf(p8)) assert.ok(n <= 220, `${n}ms is past the 220ms panel step`);
});

test('the tile stagger is capped: twelfth tile at the latest, a short step', () => {
  assert.match(app, /main\.enter[^{]*\.grid>\.tile:nth-child\(n\+13\)[^}]*animation:none/, 'tiles past the twelfth do not animate on entry');
  const m = stripComments(app).match(/calc\(min\(var\(--i,0\),(\d+)\) \* (\d+)ms/);
  assert.ok(m, 'the tile delay is capped through --i');
  assert.ok(Number(m[1]) <= 12, 'the delay cap stays at twelve tiles');
  assert.ok(Number(m[2]) <= 30, 'the stagger step stays at 30ms or under');
});

test('page and hero entrances ride the documented tokens', () => {
  const p8 = part8(app);
  assert.match(p8, /main\.enter \.page>\*[^}]*animation-duration:var\(--dur-page\)/, 'pages enter at the page step');
  assert.match(p8, /\.slide\.on \.sl-in>\*[^}]*animation-duration:var\(--dur-hero\)/, 'hero words settle inside the ceiling');
  assert.match(p8, /\.slide\.on \.sl-cover[^}]*animation-duration:var\(--dur-hero\)/, 'the hero cover too');
  const scales = [...stripComments(app).matchAll(/\.slide>\.bg\{[^}]*transform:scale\(([\d.]+)\)/g)];
  const scale = scales[scales.length - 1];
  assert.ok(scale && Number(scale[1]) <= 1.03, 'the hero backdrop scale stays a whisper');
});

test('a paused download reads calmer than a moving one, through its resume button', () => {
  const p8 = part8(app);
  assert.match(p8, /\.dl-row:has\(>\[data-act="dl-resume"\]\)[^{]*\{[^}]*opacity/, 'the paused row dims its fill');
  assert.match(p8, /\.prog \.track i[^{]*\{[^}]*transition:width 150ms/, 'fills glide a short step');
});

test('dialogues open from their centre at 180ms; menus and closing sheets stay quicker', () => {
  const p8 = part8(app);
  assert.match(p8, /\.scrim \.modal\{[^}]*transform-origin:center/, 'dialogues grow from the centre');
  assert.match(p8, /@keyframes modalIn\{from\{opacity:0;transform:translateY\(8px\) scale\(\.985\)\}\}/, 'and barely scale as they arrive');
  assert.match(p8, /\.viewer\.out\{animation-duration:var\(--dur-press\)\}/, 'closing is quicker than opening');
  assert.match(p8, /\.dropmenu,[^{]*\{[^}]*animation-duration:var\(--dur-open\)/, 'the search dropdown opens at the open step');
});

test('presses answer at once on segments and settings tabs', () => {
  const p8 = part8(app);
  assert.match(p8, /\.seg button:active\{transform:scale\(\.98\)\}/);
  assert.match(p8, /\.set-tab:active\{transform:scale\(\.98\)\}/);
  assert.match(p8, /\.switch::after\{transition:transform var\(--dur-open\)/, 'switch knobs ride the open step, not a longer one');
});

test('the new desktop motions are off under prefers-reduced-motion', () => {
  const off = reducedBlocks(app);
  assert.ok(off, 'app.css has reduced-motion blocks');
  for (const sel of ['.slide.on .sl-in', '.grid>.tile', '.prog .track i', '.seg button:active']) assert.ok(off.includes(sel), `${sel} is named`);
  assert.match(off, /animation:none/, 'entrances are removed, not only shortened');
});

test('the new Big Picture motions are off under prefers-reduced-motion, focus included', () => {
  const off = reducedBlocks(tv);
  assert.ok(off, 'tv.css has reduced-motion blocks');
  for (const sel of ['.tv-sheet-in', '.tv-hero.swap', '.tv-tab-pill', '.tv-stage [data-f]']) assert.ok(off.includes(sel), `${sel} is named`);
  assert.match(off, /animation:none|transition:none/, 'panels arrive without moving');
});

test('the small windows keep their reduced-motion blocks', () => {
  assert.match(reducedBlocks(ov), /transition:none/, 'the quick menu arrives at once');
  assert.match(reducedBlocks(media), /animation:none!important/, 'discs and cartridges sit still');
  assert.match(reducedBlocks(toast), /animation:none!important/, 'achievement toasts do not draw themselves in');
});

test('no new animation touches layout: width only on the progress fills that already had it', () => {
  // Declaration by declaration: a transform-origin naming an edge is not a layout animation.
  const widthOk = /\.prog |\ .seg>|\.su-bar i|\.isl \.ln|\.sl-ui \.dot|\.tab-pill|\.tv-tab-pill|\.tv-chip-pill/;
  for (const [name, css] of [['app.css', part8(app)], ['tv.css', part8(tv)]]) {
    for (const line of css.split('\n')) {
      for (const decl of line.split(';')) {
        const m = decl.match(/^\s*(transition|animation(?:-duration)?)\s*:\s*([^}]*)\s*$/) || decl.match(/(?:transition|animation(?:-duration)?)\s*:\s*([^,{};]+(?:,[^}]*?)?)(?=;|}|$)/);
        if (!m) continue;
        const value = decl.slice(decl.indexOf(':') + 1).replace(/[{}]/g, '');
        assert.doesNotMatch(value, /\b(height|top|left)\b/, `${name}: ${line.trim()}`);
        if (/\bwidth\b/.test(value)) assert.match(line, widthOk, `${name}: width only where a fill or a travelling pill already sized itself: ${line.trim()}`);
      }
    }
  }
});

test('the spinning disc pays for its layer only while busy', () => {
  const base = media.match(/^\.md-spin\{[^}]*\}/m);
  assert.ok(base && !base.includes('will-change'), 'no permanent layer on every disc');
  assert.match(media, /\.md-disc\.is-busy \.md-spin,\.md-umd\.is-busy \.md-spin\{animation:mdSpin 2\.4s linear infinite;will-change:transform\}/);
});

test('the achievement toast opens and closes at the calm steps', () => {
  assert.match(toast, /\.toast\.in\{animation:slide \.22s/, 'opening is quicker than the old slide');
  assert.match(toast, /\.toast\.out\{animation:leave \.12s/, 'closing is quicker still');
});

test('the quick-menu stage fades on the one motion curve', () => {
  assert.match(ov, /\.stage\{[^}]*transition:opacity \.18s cubic-bezier\(\.2,\.8,\.2,1\)/, 'the overlay rides the shared curve, not the generic ease');
});

test('every touched stylesheet has balanced braces', () => {
  for (const [name, css] of [['app.css', app], ['tv.css', tv], ['overlay.css', ov], ['media-art.css', media], ['toast.css', toast]]) {
    assert.equal((css.match(/\{/g) || []).length, (css.match(/\}/g) || []).length, name);
  }
});
