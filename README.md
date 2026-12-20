# Glass Reader

**Read long things on a calm sheet of glass.** Glass Reader lays a full-screen reader over what you're reading: a whole
ChatGPT, Claude or Gemini conversation, an article, a GitHub pull request, a Google Doc, a PDF. Everything else goes
away. Just the text, in good type, with maths, tables, code and images intact.

[![Latest release](https://img.shields.io/github/v/release/IshanG7240/glass-reader?label=download)](https://github.com/IshanG7240/glass-reader/releases/latest)
[![License: ISC](https://img.shields.io/badge/license-ISC-blue)](LICENSE)

![A ChatGPT conversation in Glass Reader](docs/screenshots/conversation.png)

<p>
  <img src="docs/screenshots/article.png" width="64%" alt="A blog post in Glass Reader, over the page it came from">
  <img src="docs/screenshots/phone.png" width="22%" alt="A Claude conversation on a phone, with the layout bar">
</p>

## What it does

- **Whole AI conversations** from ChatGPT, Claude and Gemini as one document: your prompts as headings, the answers in
  full, opening at the latest answer. Formulas, images, canvases, artifacts and interactive cards come along, as the
  page shows them now. Other chat sites are recognised too, when they mark who wrote what.
- **Any web page:** articles (just the article), GitHub READMEs, issues and diffs, Google Docs, and pages made of cards
  and charts.
- **Live in chat** marks cards connected to the open conversation. Change a supported setting and the original
  site updates the results. A **Read-only snapshot** can show earlier values. Check the original chat before
  relying on those numbers.
- **Ask** (press **/**) in the browser reader opens a follow-up box for the current ChatGPT, Claude or Gemini conversation. Press Enter to send, Shift+Enter for a new line or Esc to keep your draft and close the box. Shared chats are read-only.
- **Refresh** (**C**, or the button) reads the page again and keeps your place.
- **Files:** PDF, EPUB, Word, Markdown, HTML, text.
- **Claude Code sessions and Codex threads** (desktop): the whole session as one document instead of a scrolling terminal. On Windows, chats open in the **ChatGPT desktop app** too.
- **Five layouts** (Column, Book, Focus, Cinema, Prompter) and **ten backgrounds**, from see-through glass to themes
  matched to the light in your room.
- **Notes and history:** keep passages, write your own notes, and get back to anything you've read.
- **Private:** everything happens on your device. No account, no server, no tracking.

## Install

Pick where you read. Each takes a few minutes.

| Where | What you get | |
| --- | --- | --- |
| **Chrome, Edge, Brave** | A toolbar button: the page you're on opens in the reader. Opens files too. | [Steps](#browser-chrome-edge-brave) |
| **iPad, iPhone** | A READ tab on ChatGPT, Claude and Gemini chats in Safari | [Steps](#ipad-and-iphone) |
| **Android** | Reads chats straight from the ChatGPT, Claude and Gemini apps | [Steps](#android) |
| **Windows** | Everything: **Ctrl+Alt+C** reads whatever you're looking at (page, editor file, Claude Code, Codex, the ChatGPT app) | [Steps](#windows) |
| **Linux** | The same, for GNOME | [Steps](#linux) |

On a computer, start with the browser extension. Add the Windows or Linux app if you want one key that works
everywhere, files from your disk, and Claude Code sessions.

### Browser (Chrome, Edge, Brave)

1. Download [glass-reader-extension.zip](https://github.com/IshanG7240/glass-reader/releases/latest/download/glass-reader-extension.zip)
   and unzip it somewhere you'll keep it (the browser loads it from that folder).
2. Open the extensions page: `chrome://extensions`, `edge://extensions` or `brave://extensions`.
3. Turn on **Developer mode** (a switch at the top or side).
4. Click **Load unpacked** and pick the unzipped folder.
5. Pin it: click the puzzle-piece icon in the toolbar, then the pin next to Glass Reader.

Now open any article or chat and click the Glass Reader button (or press **Alt+Shift+G**). Click it again, or press
**Esc**, to close it.

A page opens after installing, with a **Connect** button. Ignore it unless you also install the Windows or Linux app.

Each browser profile has its own extensions, so repeat this in every profile you use.

### iPad and iPhone

1. Install **Userscripts** from the App Store and open it once. Keep the folder it suggests.
2. Turn it on: **Settings → Apps → Safari → Extensions → Userscripts** → on, and **Allow** for chatgpt.com, claude.ai
   and gemini.google.com (or All Websites).
3. In Safari, download [glass-reader.user.js](https://github.com/IshanG7240/glass-reader/releases/latest/download/glass-reader.user.js).
   In the **Files** app, move it from **Downloads** into the **Userscripts** folder.
4. Open a conversation in **Safari** and tap the blue **READ** tab on the right edge.

Use the chats in a Safari tab, not from a Home Screen icon (those don't run extensions). Chatting in the app? Open the
same chat in Safari; it's in the history there.

On iPad and iPhone it reads conversations only: no files or other web pages.

### Android

1. On the phone, download [glass-reader.apk](https://github.com/IshanG7240/glass-reader/releases/latest/download/glass-reader.apk)
   and open it. Android asks once to allow installing apps from your browser; allow it.
2. Open Glass Reader and tap the button on the welcome card to turn on **Reading from the screen**. Android takes you
   to **Accessibility**: pick Glass Reader and turn it on.
3. Open a chat in the ChatGPT, Claude or Gemini app and tap the small glass button on the right edge.

You can also **share** a message, link or file to Glass Reader, or select text and pick **Glass Reader**. If Google
Pay or a banking app stops working while it's on, see [Android details](docs/details.md#android).

### Windows

Works with Smart App Control on. You need Node.js, PowerShell 7 and Git.

1. Open **Terminal** (or PowerShell) and install those, if you haven't:

   ```powershell
   winget install OpenJS.NodeJS.LTS
   winget install Microsoft.PowerShell
   winget install Git.Git
   ```

2. Close the window, open **PowerShell 7** (search the Start menu for "PowerShell 7"), and run:

   ```powershell
   cd ~
   git clone https://github.com/IshanG7240/glass-reader
   cd glass-reader
   .\scripts\install-windows.ps1
   ```

   It sets everything up, starts Glass Reader in the tray (a page icon) and starts it at sign-in from now on. Keep the
   `glass-reader` folder where it is.
3. For web pages, add the browser extension: as in [Browser](#browser-chrome-edge-brave) steps 2–4, but pick the
   folder `glass-reader\dist\glass-reader-extension` (in your user folder). On the page that opens, click **Connect**
   and allow what the browser asks.
4. If VS Code or Cursor is open, run **Developer: Reload Window** there (Ctrl+Shift+P).

Then press **Ctrl+Alt+C** on a web page, an open file in VS Code or Cursor, or a Claude Code terminal.
**Ctrl+Alt+R** shows and hides the reader.

| To | Run, in PowerShell 7 in the `glass-reader` folder |
| --- | --- |
| Update | `.\scripts\install-windows.ps1 -Update`, then click reload on Glass Reader on each browser's extensions page |
| Use other keys | `.\scripts\install-windows.ps1 -ReadKey 'Control+Shift+F10' -ToggleKey 'Control+Shift+F9'` |
| Uninstall | `.\scripts\install-windows.ps1 -Uninstall` |

### Linux

For GNOME (Ubuntu and others). You need Node.js 20+ and Git.

```bash
git clone https://github.com/IshanG7240/glass-reader
cd glass-reader
npm install
sudo scripts/install-apparmor.sh    # Ubuntu 23.10 and newer only
scripts/install-gnome.sh            # Ctrl+Alt+R, Ctrl+Alt+C, start at login
scripts/install-extensions.sh       # VS Code / Cursor, and the browser extension
scripts/install-kitty.sh            # only if you use the kitty terminal
```

Then add the browser extension: as in [Browser](#browser-chrome-edge-brave) steps 2–4, but pick
`glass-reader/dist/glass-reader-extension`, and click **Connect** on the page that opens. Reload open VS Code or
Cursor windows. Each script takes `--uninstall`. To update: `git pull`, `npm install`, and run the scripts again.

## Using it

Move the mouse or tap to bring up the control bar. With a keyboard:

| | Key | Does |
| --- | --- | --- |
| **Reading** | `↑` `↓` · `Space` · `←` `→` / swipe | Scroll, page, turn the page |
| | `P` · `,` `.` | Auto-play · slower / faster |
| **Layout & text** | `1`–`5` | Column, Book, Focus, Cinema, Prompter |
| | `−` `+` · `[` `]` · `L` | Text size · line width · line height |
| | `T` · `F` | Background · typeface |
| **Documents** | `R` | History: everything you've read, searchable |
| | `⌫` · `⇧⌫` | Back · forward between documents |
| | `C` | Read the page again (a chat that has grown); on the desktop, Claude Code sessions |
| **Notes** | `S` · `M` | Keep the selected text · show / hide notes |
| **Window** | `?` · `Esc` | All keys · close |

`?` lists every key for the version you're using. Your place in each document is remembered.

**Ctrl+Alt+C** (Windows, Linux) reads what's in front of you:

| You're in | It opens |
| --- | --- |
| Chrome, Edge or Brave | The page: the article, the whole chat, a GitHub diff, a Google Doc. With text selected, just that. |
| VS Code or Cursor | The open file or selection, unsaved edits included |
| A terminal running Claude Code | That session, at the latest answer |
| Anything else | A list of your Claude Code sessions to pick from |

**Notes:** select text and press `S` to keep it; type your own notes at the bottom of the panel. Copy them all as
Markdown with the copy button.

## Your data

Glass Reader reads a page only when you ask (the button, the tab or the key), with the sign-in you already have on that
site. What it reads stays on your device. Details: [PRIVACY.md](extension/standalone/PRIVACY.md).

Settings, notes and history are kept per version, and don't move between them:

| Version | Kept in |
| --- | --- |
| Windows, Linux | `Documents/Glass Reader/`, as files (notes also as `notes.md`, with backups) |
| Browser extension | The extension, for every site (per browser profile). Removing the extension removes them. |
| iPad, iPhone | The userscript, shared by ChatGPT, Claude and Gemini |

## Troubleshooting

- **Ctrl+Alt+C opens the Claude Code list on a web page.** That browser isn't connected: right-click the Glass Reader
  button → **Options** → **Connect**. No button? Load the extension first (Windows step 3).
- **The button isn't on the toolbar.** It's under the puzzle-piece icon; pin it.
- **"Glass Reader can't run on this page".** Browsers keep their own pages (settings, the Web Store, the PDF viewer)
  closed to extensions. Open the PDF in the reader instead (the folder button).
- **No READ tab on the iPad.** Check step 2 (Userscripts allowed on that site), and use a Safari tab.
- **Windows: "running scripts is disabled".** Run `pwsh -ExecutionPolicy Bypass -File scripts\install-windows.ps1`.
- **Something reads wrong.** [Open an issue](https://github.com/IshanG7240/glass-reader/issues) with the line at the
  bottom of the document ("Read from …") and a share link if you can.

## More

- [How it works, formats, layouts and themes, Claude Code, Android](docs/details.md)
- [Building it yourself](docs/details.md#build-from-source) · [Contributing](CONTRIBUTING.md)

## License

[ISC](LICENSE). Readability.js is Mozilla's, under the Apache License 2.0 ([its license](extension/browser/Readability-LICENSE.md)).
