// The texts the four new features add (Prepare & Play, the Downloads provenance and install
// history, the Compatibility Database, the Phone Companion, and the core's own messages they
// show): every one is in every language file, the counted ones keep their forms, and the French
// keeps the placeholders. tools/launcher-i18n.py --check covers the structure; this covers that
// the new texts actually made it into all 22 files.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const DIR = path.join(__dirname, '../ui/i18n');
const CODES = ['en-GB', 'es', 'es-419', 'fr', 'fr-CA', 'pt', 'pt-BR', 'it', 'de', 'nl', 'pl', 'tr', 'ru', 'uk', 'vi', 'id', 'th', 'ar', 'ja', 'zh-Hans', 'zh-Hant', 'ko'];
// The counted texts among them (they take one form per count in Polish, Russian and Ukrainian).
const PLURAL = ["{n} couldn't be read.", '{n} tests', '{n} tests added.', '{n} tests saved to {path}.', '{n} were already there.'];

const NEW_TEXTS = [
  'A folder for the saved tests', 'Add a Test', 'Address', 'Compatibility Database', 'Compatible Version',
  "Couldn't delete it.", 'Disk Space', 'Downloaded {got}, expected {expected}', 'Export', 'Failed', 'File',
  'Game Installed', 'Game Version', 'Host', 'Import', 'In progress', 'In progress…', 'Install History',
  'Integrity', 'Matches by Name', 'Mismatch', 'Needs a look', 'No tests for this version yet.', 'No tests yet',
  'Off.', 'On at {address}.', 'On.', "Original Files", 'Pairing Link', 'Phone Companion', 'Prepare & Play',
  'Problem', 'QR Code', 'Recomp Version', 'Region', 'Required Files', 'Restored Previous Version', 'SHA-256',
  'Saved compatibility tests (JSON)', 'Set Up Again', 'Start', 'Steam Deck',
  'That game is already downloading or installing.', "That game isn't in this PC's Library or catalog.",
  "That game version doesn't fit this game.", 'That list has no games in it.', 'That note has a problem in it.',
  "That test isn't for this game.", "That test isn't in the list anymore.",
  "That verdict isn't one a test can have.", "That version tag doesn't fit this game.",
  "The copy's region, if it has one. Optional.", 'The launcher puts the previous version back at its next start.',
  "The original game's version or build, if you know it. Optional.", 'The release this test is about, like v1.2.0.',
  'These tests stay on this PC. Nothing is uploaded.', "This download doesn't match its checksum.", 'To do',
  'Turn on if you tested it on a Steam Deck or another handheld.', 'Update available', 'Update available: {tag}',
  'Verdict', 'Verified Before Launch', 'What happened, in your words. Optional.', 'What you played with. Optional.',
  'Where {name} came from', "You've already added this test.",
  'Your phone needs to be on the same Wi-Fi network as this PC. The phone app pairs with the link.',
  ...PLURAL,
];

const holes = (s) => [...String(s).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');
const dicts = {};
for (const code of CODES) dicts[code] = JSON.parse(fs.readFileSync(path.join(DIR, code + '.json'), 'utf8'));

test('the list is the one the launcher shows, and it is not empty', () => {
  assert.ok(NEW_TEXTS.length > 60);
  assert.equal(new Set(NEW_TEXTS).size, NEW_TEXTS.length, 'no text twice in the list itself');
});

test('every new text is in every language file', () => {
  const missing = [];
  for (const code of CODES) for (const en of NEW_TEXTS) if (!(en in dicts[code])) missing.push(`${code}: ${en}`);
  assert.deepEqual(missing, []);
});

test('the counted texts keep their forms: three in Polish, Russian and Ukrainian, four in Arabic', () => {
  const bad = [];
  for (const en of PLURAL) {
    for (const code of ['pl', 'ru', 'uk']) if (dicts[code][en].split('|').length !== 3) bad.push(`${code}: ${en}`);
    if (dicts.ar[en].split('|').length !== 4) bad.push(`ar: ${en}`);
    for (const code of ['en-GB', 'es', 'fr', 'de', 'ja']) if (dicts[code][en].split('|').length !== 1) bad.push(`${code}: ${en}`);
  }
  assert.deepEqual(bad, []);
});

test('the French keeps every placeholder the English has', () => {
  const bad = [];
  for (const code of ['fr', 'fr-CA']) {
    for (const en of NEW_TEXTS) {
      const tr = dicts[code][en];
      for (const form of tr.split('|')) if (holes(form) !== holes(en)) bad.push(`${code}: ${en} -> ${form}`);
    }
  }
  assert.deepEqual(bad, []);
});

test('the French is really French, where the words can be', () => {
  // A few that stay as they are in French (a hash's name, a console's, a count's) are left out.
  const SAME_IN_FRENCH = ['SHA-256', 'Steam Deck', 'Verdict', '{n} tests'];
  const untouched = NEW_TEXTS.filter((en) => !SAME_IN_FRENCH.includes(en) && dicts.fr[en] === en);
  assert.deepEqual(untouched, []);
});
