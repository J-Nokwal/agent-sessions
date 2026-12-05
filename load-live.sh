#!/usr/bin/env bash
# Load (or reload, after editing) the extension into the RUNNING GNOME Shell
# without logging out.
#
# GNOME Shell caches an extension's JavaScript modules by file path, so this
# snapshots ./extension into a fresh directory under $XDG_RUNTIME_DIR (wiped at
# logout) and builds a one-line command for Looking Glass that unloads the
# previous copy and loads the snapshot. The line is copied to the clipboard.
#
#   ./load-live.sh                 snapshot + copy the command + show steps
#   ./load-live.sh --snippet-only  snapshot + print only the command
set -euo pipefail

UUID="claude-sessions@claude-gnome-hooks"
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/extension"
BASE="${XDG_RUNTIME_DIR:?XDG_RUNTIME_DIR is not set}/claude-sessions-live"

glib-compile-schemas --strict "$SRC/schemas"

# Keep the newest existing snapshot (it is the one currently loaded); drop older ones.
mkdir -p "$BASE"
find "$BASE" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | sort -n | head -n -1 |
    while read -r old; do rm -rf -- "${BASE:?}/$old"; done

# GNOME requires the directory name to equal the UUID.
SNAP="$BASE/$(date +%s%N)/$UUID"
mkdir -p "$(dirname "$SNAP")"
cp -rL "$SRC" "$SNAP"

# Looking Glass splits input on ';' and returns the last segment, so the
# command must contain no other ';' and end with an expression.
SNIPPET="const u = '$UUID', m = Main.extensionManager, o = m.lookup(u); if (o) await m.unloadExtension(o); await m.loadExtension(m.createExtensionObject(u, Gio.File.new_for_path('$SNAP'), 2)); m.enableExtension(u); await new Promise(r => setTimeout(r, 500)); ({1: 'ACTIVE', 2: 'INACTIVE', 3: 'ERROR', 4: 'OUT OF DATE'})[m.lookup(u).state] + ' ' + m.lookup(u).error"

if [[ "${1:-}" == "--snippet-only" ]]; then
    printf '%s\n' "$SNIPPET"
    exit 0
fi

copied=no
if [[ -n "${WAYLAND_DISPLAY:-}" ]] && command -v wl-copy >/dev/null; then
    printf '%s' "$SNIPPET" | wl-copy >/dev/null 2>&1 && copied=yes
fi

cat <<MSG
Snapshot: $SNAP

$( [[ $copied == yes ]] && echo "The command is on your clipboard." || printf 'Copy this command:\n\n%s\n' "$SNIPPET" )

  1. Press Alt+F2, type  lg  and press Enter   (opens Looking Glass)
  2. Paste with Ctrl+V and press Enter
  3. Expect the result "ACTIVE " (otherwise it shows the error)
  4. Press Esc to close Looking Glass

Run this script again after editing the code to reload it the same way.
MSG
