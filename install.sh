#!/usr/bin/env bash
# Install the extension for the current user by symlinking it into the GNOME
# Shell extensions directory (edits in ./extension then apply on next load).
set -euo pipefail

UUID="claude-sessions@claude-gnome-hooks"
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/extension"
DEST_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions"
DEST="$DEST_DIR/$UUID"

glib-compile-schemas --strict "$SRC/schemas"

mkdir -p "$DEST_DIR"
if [[ -e "$DEST" && ! -L "$DEST" ]]; then
    echo "error: $DEST exists and is not a symlink; remove it first" >&2
    exit 1
fi
ln -sfn "$SRC" "$DEST"
echo "Installed: $DEST -> $SRC"

if gnome-extensions info "$UUID" >/dev/null 2>&1; then
    gnome-extensions enable "$UUID"
    echo "Enabled. Code changes need a log out / log in to reload on Wayland."
else
    cat <<MSG
GNOME Shell only discovers new extensions when it starts. Either:
  - load it now, without logging out:  ./load-live.sh
  - or log out and back in, then run:  gnome-extensions enable $UUID
MSG
fi
