const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8');
const source = app.match(/^function settingsNavKey\([^]*?^}/m)[0];

function context(keys) {
  const nav = {};
  const tabs = keys.map((key) => {
    const tab = {
      key,
      hidden: false,
      disabled: false,
      focused: false,
      focus() { this.focused = true; },
    };
    tab.closest = (selector) => selector === '.set-tab' ? tab : selector === '.set-nav' ? nav : null;
    return tab;
  });
  const c = vm.createContext({
    $$: (selector, root) => root === nav ? tabs : [],
  });
  vm.runInContext(source, c);
  return { c, tabs };
}

test('arrow keys move through every visible Settings section without activating one', () => {
  const { c, tabs } = context(['general', 'account', 'sources']);
  const event = { target: tabs[1], key: 'ArrowDown', prevented: false, preventDefault() { this.prevented = true; } };
  assert.equal(c.settingsNavKey(event), true);
  assert.equal(event.prevented, true);
  assert.equal(tabs[2].focused, true);
  assert.equal(tabs.some((tab) => tab.clicked), false);
});

test('Home and End reach the first and last section, including the icon-only rail', () => {
  const { c, tabs } = context(['general', 'account', 'sources']);
  c.settingsNavKey({ target: tabs[1], key: 'End', preventDefault() {} });
  assert.equal(tabs[2].focused, true);
  c.settingsNavKey({ target: tabs[1], key: 'Home', preventDefault() {} });
  assert.equal(tabs[0].focused, true);
});

test('filtered-out sections are skipped by keyboard navigation', () => {
  const { c, tabs } = context(['general', 'account', 'sources']);
  tabs[1].hidden = true;
  c.settingsNavKey({ target: tabs[0], key: 'ArrowDown', preventDefault() {} });
  assert.equal(tabs[2].focused, true);
});
