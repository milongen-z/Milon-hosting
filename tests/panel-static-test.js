'use strict';
// Panel static test — browser ছাড়াই মূল professional জিনিসগুলো যাচাই।
// Run: node tests/panel-static-test.js
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const js = fs.readFileSync(path.join(root, 'assets', 'panel.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'assets', 'panel.css'), 'utf8');
let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log('✔', name); };

check('native confirm() নেই, নিজের modal আছে', () => {
  assert(!/[^a-zA-Z]confirm\(/.test(js.replace(/\/\/.*$/gm, '')));
  assert(html.includes('id="confirm-overlay"') && js.includes('confirmModal'));
});
check('cache-bust version আছে', () => assert(/panel\.js\?v=/.test(html) && /panel\.css\?v=/.test(html)));
check('hidden tab-এ polling বন্ধ, ফিরলে refresh', () => {
  assert(js.includes('document.hidden') && js.includes('visibilitychange'));
});
check('STOP সত্যি বন্ধ নিশ্চিত করে', () => {
  assert(js.includes('Bot বন্ধ হচ্ছে') && js.includes('cancelActiveRunsFor'));
});
check('double-click guard আছে', () => {
  assert(js.includes('singleActionBusy') && js.includes('botBusy') && js.includes('allActionBusy'));
});
check('footer-এ Author branding', () => assert(html.includes('𝕸𝖎𝖑𝖔𝖓') && html.includes('MILON HOSTING')));
check('mobile header nowrap + moon লুকানো', () => {
  assert(css.includes('white-space:nowrap') && css.includes('.moon{display:none}'));
});
check('modal + spinner CSS আছে', () => assert(css.includes('.modal-overlay') && css.includes('@keyframes mh-spin')));
check('approve fail-এ rollback', () => assert(js.includes('previousApproved')));
console.log(`\n✅ panel static test: ${passed}টা পাস`);
