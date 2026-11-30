#!/usr/bin/env node
// Builds the browser extension:
//
//   dist/glass-reader-extension/      load it unpacked (chrome://extensions → Developer
//                                     mode → Load unpacked), or…
//   dist/glass-reader-extension.zip   …send this, or upload it to the Chrome Web Store.
//
// reader.js is the same in-page reader as the iPad userscript (ios/overlay.js, built
// with extension: true); background.js is extension/standalone/background.js plus the
// page capture from extension/browser/background.js. One extension for everyone: what
// talking to the desktop app needs is optional, asked for on its options page.   npm run build:extension

'use strict';
const fs = require('fs');
const path = require('path');
const JSZip = require('jszip');
const { overlay, ROOT } = require('./build-userscript.js');

const R = (...p) => path.join(ROOT, ...p);
const OUT = R('dist', 'glass-reader-extension');
const pkg = require(R('package.json'));
// Fixes the extension's id (djjikkodnddhgoomkibakahammkgdppj), which the desktop app's
// helper is registered for (scripts/install-extensions.sh, scripts/windows-extensions.js).
const KEY = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAvOk7MUdHRtwgTwXKjgwnVpDWOvEeuAZfbvwgAgliZEKEkmgey09UppLnhYagUjdXR2Ux1yDsLV5CFcM+stk/b1Iw0n5DamtgYcOpLaaJEWpuj/jjBunuLGqGDsWOFKPi4tMgMnPb9Q45iF54CVzulmLSTpqGPUytbM/TuhMxVOQvWaI8ZEc/XhosXRsxr0hYx+pGn9cLO6s9epWsh193UWfr3hho9AyJZVz1aMYORH8ZN2FYkKfE2ryKTCp0sv380n7GorTTGvfq1UTCb/pckRuQ2lKF1DdOgO98PtCnO+Y5CA3tEt+AQWWBInrur1QCOUXWru5QPTaFMRal4QbjswIDAQAB';

function manifest() {
  const icons = Object.fromEntries([16, 32, 48, 128].map((n) => [n, `icons/${n}.png`]));
  return {
    manifest_version: 3,
    name: 'Glass Reader',
    version: pkg.version,
    key: KEY,
    description: 'Read any page on a calm sheet of glass: articles, GitHub, Google Docs, and whole ChatGPT, Claude and Gemini chats.',
    permissions: ['activeTab', 'scripting', 'storage'],
    optional_permissions: ['nativeMessaging', 'webNavigation'], // for the desktop app, if you connect it
    optional_host_permissions: ['<all_urls>'],
    background: { service_worker: 'background.js' },
    action: { default_title: 'Read this page in Glass Reader (Alt+Shift+R)', default_icon: icons },
    icons,
    options_ui: { page: 'options.html', open_in_tab: true },
    commands: { _execute_action: { suggested_key: { default: 'Alt+Shift+R' }, description: 'Read this page in Glass Reader' } },
    minimum_chrome_version: '110',
  };
}

// captureTab() and everything after it.
function captureSource() {
  const src = fs.readFileSync(R('extension', 'browser', 'background.js'), 'utf8');
  const at = src.indexOf('async function captureTab(');
  if (at < 0) throw new Error('captureTab() not found in extension/browser/background.js');
  return src.slice(at);
}

async function main() {
  const t0 = Date.now();
  const { code } = await overlay({ extension: true });
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(path.join(OUT, 'icons'), { recursive: true });
  const files = {
    'manifest.json': JSON.stringify(manifest(), null, 2) + '\n',
    'background.js': fs.readFileSync(R('extension', 'standalone', 'background.js'), 'utf8') + '\n' + captureSource(),
    'reader.js': code,
    'options.html': fs.readFileSync(R('extension', 'standalone', 'options.html')),
    'options.js': fs.readFileSync(R('extension', 'standalone', 'options.js')),
    'Readability.js': fs.readFileSync(R('extension', 'browser', 'Readability.js')),
    'Readability-LICENSE.md': fs.readFileSync(R('extension', 'browser', 'Readability-LICENSE.md')),
  };
  for (const n of [16, 32, 48, 128]) files[`icons/${n}.png`] = fs.readFileSync(R('extension', 'standalone', 'icons', `${n}.png`));
  const zip = new JSZip();
  for (const [name, data] of Object.entries(files)) {
    fs.writeFileSync(path.join(OUT, name), data);
    zip.file(name, data);
  }
  const zipPath = OUT + '.zip';
  fs.writeFileSync(zipPath, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  const kb = (n) => Math.round(n / 1024) + ' KB';
  console.log(`${path.relative(ROOT, OUT)}/ and ${path.basename(zipPath)} (${kb(fs.statSync(zipPath).size)}) in ${Date.now() - t0} ms`);
}

main().catch((e) => { console.error(e.message || e); process.exit(1); });
