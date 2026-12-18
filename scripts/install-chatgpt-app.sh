#!/usr/bin/env bash
# Lets Ctrl+Alt+C read the ChatGPT desktop app (it holds Codex too).
# Adds a launcher in ~/.local/share/applications that starts the app with a debugging
# port on 127.0.0.1 (a random one; Chromium writes it to ~/.config/Codex/DevToolsActivePort).
# Restart the app once afterwards.
#
# Usage:  scripts/install-chatgpt-app.sh   |   scripts/install-chatgpt-app.sh --uninstall
set -euo pipefail
DESKTOP="$HOME/.local/share/applications/chatgpt.desktop"
SYSTEM=/usr/share/applications/chatgpt.desktop

if [[ "${1:-}" == "--uninstall" ]]; then rm -f "$DESKTOP"; echo "ChatGPT launcher restored."; exit 0; fi
[[ -f "$SYSTEM" ]] || { echo "The ChatGPT desktop app isn't installed ($SYSTEM missing)."; exit 1; }
mkdir -p "$(dirname "$DESKTOP")"
sed -E 's#^Exec=chatgpt#Exec=chatgpt --remote-debugging-port=0#' "$SYSTEM" > "$DESKTOP"
update-desktop-database "$(dirname "$DESKTOP")" 2>/dev/null || true
echo "Done. Quit the ChatGPT app fully and open it again from the launcher."
