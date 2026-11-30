#!/usr/bin/env node
// Windows: lets Ctrl+Alt+C read what you're looking at in browsers and editors (what
// install-extensions.sh does on Linux). Run by install-windows.ps1.
//
//   * registers the browser helper (bin/browser-host.js) with Chrome, Edge, Brave and
//     Chromium for your user, so the browser extension can talk to it
//     (native messaging; no network). It is built here (dist/glass-reader-extension);
//     you load it once by hand.
//   * builds the VS Code extension (extension/vscode) and installs it into VS Code and
//     Cursor, whichever you have
//
// Usage:  node scripts/windows-extensions.js [--uninstall]

'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, execSync } = require('node:child_process');
const JSZip = require('jszip');

if (process.platform !== 'win32') { console.error('This is for Windows; use scripts/install-extensions.sh elsewhere.'); process.exit(1); }

const ROOT = path.join(__dirname, '..');
const HOST_NAME = 'com.glassreader.host';
const EXT_ID = 'djjikkodnddhgoomkibakahammkgdppj'; // fixed by KEY in scripts/build-extension.js
const DIR = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'glass-reader', 'browser-host');
const BROWSERS = ['Google\\Chrome', 'Microsoft\\Edge', 'BraveSoftware\\Brave-Browser', 'Chromium'];
const key = (b) => `HKCU\\Software\\${b}\\NativeMessagingHosts\\${HOST_NAME}`;
const reg = (args) => execFileSync('reg', args, { stdio: 'ignore', windowsHide: true });
const have = (cmd) => { try { execFileSync('where', [cmd], { stdio: 'ignore' }); return true; } catch { return false; } };
const EDITORS = ['code', 'cursor'].filter(have);
const editor = (cmd, args) => execSync(`${cmd} ${args}`, { stdio: 'ignore', windowsHide: true });

async function install() {
  fs.mkdirSync(DIR, { recursive: true });
  // The browser starts this; it runs the helper with the same Node as now.
  const launcher = path.join(DIR, 'browser-host.cmd');
  fs.writeFileSync(launcher, `@echo off\r\nchcp 65001 >nul\r\n"${process.execPath}" "${path.join(ROOT, 'bin', 'browser-host.js')}" %*\r\n`);
  const manifest = path.join(DIR, `${HOST_NAME}.json`);
  fs.writeFileSync(manifest, JSON.stringify({
    name: HOST_NAME,
    description: 'Glass Reader: lets Ctrl+Alt+C read the current tab',
    path: launcher,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${EXT_ID}/`],
  }, null, 2) + '\n');
  for (const b of BROWSERS) reg(['add', key(b), '/ve', '/t', 'REG_SZ', '/d', manifest, '/f']);
  console.log('  registered the browser helper (Chrome, Edge, Brave, Chromium)');
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build-extension.js')], { cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true });
  console.log('  built the browser extension');

  const pkg = require(path.join(ROOT, 'extension', 'vscode', 'package.json'));
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="utf-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension=".json" ContentType="application/json" /><Default Extension=".js" ContentType="application/javascript" /><Default Extension=".vsixmanifest" ContentType="text/xml" /></Types>\n');
  zip.file('extension.vsixmanifest', `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${pkg.name}" Version="${pkg.version}" Publisher="${pkg.publisher}" />
    <DisplayName>Glass Reader</DisplayName>
    <Description xml:space="preserve">Lets Glass Reader's Ctrl+Alt+C read the file open in the editor.</Description>
    <Categories>Other</Categories>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${pkg.engines.vscode}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="ui" />
    </Properties>
  </Metadata>
  <Installation><InstallationTarget Id="Microsoft.VisualStudio.Code" /></Installation>
  <Dependencies />
  <Assets><Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" /></Assets>
</PackageManifest>
`);
  for (const f of ['package.json', 'extension.js']) zip.file(`extension/${f}`, fs.readFileSync(path.join(ROOT, 'extension', 'vscode', f)));
  const vsix = path.join(DIR, 'glass-reader.vsix');
  fs.writeFileSync(vsix, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  let failed = false;
  for (const e of EDITORS) {
    try { editor(e, `--install-extension "${vsix}" --force`); console.log(`  installed the extension in ${e === 'code' ? 'VS Code' : 'Cursor'} (open windows: Developer: Reload Window)`); }
    catch (err) { failed = true; console.error(`  couldn't install the extension in ${e}: ${err.message}`); }
  }
  if (failed) process.exitCode = 1;
}

function uninstall() {
  for (const b of BROWSERS) { try { reg(['delete', key(b), '/f']); } catch { /* not there */ } }
  for (const e of EDITORS) { try { editor(e, '--uninstall-extension local.glass-reader'); } catch { /* not there */ } }
  fs.rmSync(DIR, { recursive: true, force: true });
  console.log('  removed the browser helper and editor extension (remove the browser extension on its extensions page)');
}

if (process.argv.includes('--uninstall')) uninstall();
else install().catch((e) => { console.error(e.message || e); process.exit(1); });
